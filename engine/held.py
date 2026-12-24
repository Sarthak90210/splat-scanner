"""Finds and compares points on something held in the hand. It fills little of a photo and is often smooth or shiny,
so each photo is first enlarged around it. The points are LoMa's (MIT licence), which Spirula finds in the enlarged photos.

held.py enlarge <photos> <masks> <list> <work>   cuts the object out of each photo on the list, for Spirula
held.py points <list> <work>                     writes what Spirula found there as text, for COLMAP to import
held.py alike <list> <work> <out>                writes which other photos each photo looks like, the best first
held.py match <pairs> <work> <model> <out>       writes which points of each pair of photos are the same, for COLMAP to import
"""
import json
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import cv2
import numpy as np

SIDE = 768  # the object is enlarged to this many pixels. More found no more points that fit
POINTS = 1024  # the most points of a photo
SURE = .1
FEWEST = 12
SAMPLE = 64  # points that say whether two photos look alike
SAME = .7


def enlarge(photos, masks, wanted, work):
    photos, masks, work = Path(photos), Path(masks), Path(work)
    for part in ('photos', 'masks', 'where'): (work / part).mkdir(parents=True, exist_ok=True)

    def one(name):
        image = cv2.imdecode(np.fromfile(photos / name, np.uint8), cv2.IMREAD_COLOR)
        mask = cv2.imdecode(np.fromfile(masks / f'{name}.png', np.uint8), cv2.IMREAD_GRAYSCALE)
        ys, xs = np.nonzero(mask)
        if len(ys) < 2000: return
        zoom = SIDE / (max(np.ptp(xs), np.ptp(ys)) * 1.1 + 16)
        move = np.array([[zoom, 0, SIDE / 2 - zoom * (xs.min() + xs.max()) / 2], [0, zoom, SIDE / 2 - zoom * (ys.min() + ys.max()) / 2]])
        image = cv2.warpAffine(image, move, (SIDE, SIDE), flags=cv2.INTER_AREA if zoom < 1 else cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
        inside = (cv2.warpAffine(mask, move, (SIDE, SIDE)) > 127).astype(np.uint8)
        image = cv2.cvtColor(image, cv2.COLOR_BGR2LAB)
        image[..., 0] = cv2.createCLAHE(3, (8, 8)).apply(image[..., 0])
        image = cv2.cvtColor(image, cv2.COLOR_LAB2BGR)
        image[cv2.dilate(inside, np.ones((15, 15), np.uint8)) == 0] = np.median(image[inside > 0], 0)
        cv2.imencode('.jpg', image, [cv2.IMWRITE_JPEG_QUALITY, 95])[1].tofile(work / 'photos' / name)
        cv2.imencode('.png', cv2.erode(inside, np.ones((5, 5), np.uint8)) * 255)[1].tofile(work / 'masks' / f'{name}.png')
        (work / 'where' / f'{name}.json').write_text(json.dumps([zoom, *move[:, 2]]))

    with ThreadPoolExecutor(8) as pool: list(pool.map(one, wanted))


# What Spirula found in one photo: places in the enlarged photo, and what each looks like. The layout is in its src/sfm/core/Features.h.
def found(work, name):
    data = (Path(work) / 'found' / f'{Path(name).stem}.bin').read_bytes()
    count, size = np.frombuffer(data, np.uint32, 2, 16)
    at = np.frombuffer(data, np.float32, count * 4, 28).reshape(count, 4)[:, :2]
    return at, np.frombuffer(data, np.float32, count * size, 28 + 16 * count).reshape(count, size)


def points(wanted, work):
    work = Path(work)
    (work / 'import').mkdir(exist_ok=True)

    def one(name):
        if not (work / 'where' / f'{name}.json').exists(): at, zoom = np.empty((0, 2)), 1
        else:
            zoom, *shift = json.loads((work / 'where' / f'{name}.json').read_text())
            at = (found(work, name)[0] - .5 - shift) / zoom + .5  # the middle of a pixel is .5 here and 0 for OpenCV
        nothing = ' 0' * 128  # COLMAP wants to know what points look like, but never uses it here
        (work / 'import' / f'{name}.txt').write_text(f'{len(at)} 128\n' + ''.join(f'{x:.2f} {y:.2f} {1 / zoom:.3f} 0{nothing}\n' for x, y in at), newline='\n')

    with ThreadPoolExecutor(4) as pool: list(pool.map(one, wanted))


def alike(wanted, work, out):
    names = sorted(p.name[:-5] for p in (Path(work) / 'where').iterdir())
    looks = [found(work, name)[1] for name in names]
    names = [name for name, look in zip(names, looks) if len(look)]
    looks = [look / np.linalg.norm(look, axis=1, keepdims=True) for look in looks if len(look)]
    ends = np.cumsum([0, *map(len, looks)])
    every = np.concatenate(looks) if looks else None
    answer = {}
    for name in wanted:
        if name not in names: continue
        own = looks[names.index(name)]
        best = np.maximum.reduceat(own[::max(1, len(own) // SAMPLE)] @ every.T, ends[:-1], axis=1)  # how much each of its points looks like one in each photo
        answer[name] = [names[i] for i in np.argsort(-((best > SAME).sum(0) + best.mean(0)))[:150]]
    Path(out).write_text(json.dumps(answer))


def match(pairs, work, model, out):
    import onnxruntime as ort
    options = ort.SessionOptions()
    options.enable_mem_pattern = False  # as DirectML asks for
    options.log_severity_level = 3
    for size, count in (('batch', 1), ('n0', POINTS), ('n1', POINTS)): options.add_free_dimension_override_by_name(size, count)  # faster than leaving it open
    session = ort.InferenceSession(model, options, providers=[('DmlExecutionProvider', dict(performance_preference='high_performance')), 'CPUExecutionProvider'])
    ready = {}

    def load(name):
        if name not in ready:
            at, looks = found(work, name)
            fill = lambda v: np.concatenate([v, np.zeros((POINTS - len(v), v.shape[1]), np.float32)])[None].astype(np.float32)
            ready[name] = len(at), fill(at * 2 / SIDE - 1), fill(looks)
        return ready[name]

    with open(out, 'w', newline='\n') as file:
        for pair in pairs:
            (many, at0, looks0), (others, at1, looks1) = (load(name) for name in pair.split())
            to, sure = (answer[0] for answer in session.run(['m0', 'mscores0'], dict(kpts0=at0, kpts1=at1, desc0=looks0, desc1=looks1)))
            good = np.flatnonzero((to >= 0) & (sure > SURE))
            good = good[(good < many) & (to[good] < others)]
            if len(good) >= FEWEST: file.write('\n'.join([pair, *(f'{i} {to[i]}' for i in good), '', '']))


task, listed = sys.argv[1], sys.argv[4 if sys.argv[1] == 'enlarge' else 2]
lines = Path(listed).read_text().splitlines()
if task == 'enlarge': enlarge(*sys.argv[2:4], lines, sys.argv[5])
else: dict(points=points, alike=alike, match=match)[task](lines, *sys.argv[3:])
