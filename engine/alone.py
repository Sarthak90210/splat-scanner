"""Keeps only the thing a scan goes around. The cut-outs of single photos also catch other things nearby, or miss it.
Where it stands follows from all photos together, so each cut-out is held against that.

alone.py <model> <cut-outs> <out>   The cut-outs are frame_00000.png and so on, one for each photo of the model in name order, white where the thing is.
Writes <out>/<photo>.png for the trainer: 255 is the thing, 190 is known to be empty, 0 is ignored. thing.json says where it is.
"""
import json
import os
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
os.environ['OPENBLAS_NUM_THREADS'] = '1'  # with more, NumPy crashes or hangs when several threads multiply large tables
import cv2
import numpy as np
sys.path[:0] = [str(Path(__file__).resolve().parent), str(Path(__file__).resolve().parent / 'perf' / 'src')]
import scene

IGNORE, EMPTY, KEEP = 0, 190, 255
SEEN = 3       # photos that must show a point before it counts
AGREE = .6     # share of them whose cut-out has it
RIM = .006     # close around the thing a cut-out can be wrong, so that much of its size is ignored
FEWEST = 50    # points that say where the thing is


def middle(xyz, weight):
    """The ball that holds most of what the photos agree on. A few points of other things do not move it."""
    center = np.array([v[order := np.argsort(v)][np.searchsorted(np.cumsum(weight[order]), weight.sum() / 2)] for v in xyz.T])
    inside = np.ones(len(xyz), bool)
    for _ in range(20):
        away = np.linalg.norm(xyz - center, axis=1)
        inside = away <= 3 * np.median(away[inside])
        center = xyz[inside].mean(0)
    low, high = np.percentile(xyz[inside], [1, 99], axis=0)
    return (low + high) / 2, np.linalg.norm(high - low) / 2


def alone(model, cuts, out):
    cameras, poses, names, xyz, _, (point, photo) = scene.read_model(model)
    cuts, out = Path(cuts), Path(out)
    order = sorted(poses)

    def place(name, points):
        R, t, camera = poses[name]
        c, view = cameras[camera], points @ R.T + t
        depth = np.maximum(view[:, 2], 1e-6)
        return np.stack([view[:, 0] / depth * c['fx'] + c['cx'], view[:, 1] / depth * c['fy'] + c['cy']], 1), view[:, 2]

    seen_by = {names[n]: point[photo == n] for n in names}
    read = lambda i: (cv2.imdecode(np.fromfile(cuts / f'frame_{i:05}.png', np.uint8), cv2.IMREAD_GRAYSCALE) > 127).astype(np.uint8)

    def votes(i):
        cut, mine = read(i), seen_by[order[i]]
        x, y = place(order[i], xyz[mine])[0].astype(int).T
        return mine[cut[y.clip(0, cut.shape[0] - 1), x.clip(0, cut.shape[1] - 1)] > 0]

    with ThreadPoolExecutor(8) as pool:
        inside = np.bincount(np.concatenate(list(pool.map(votes, range(len(order))))), minlength=len(xyz))
        total = np.bincount(point, minlength=len(xyz))
        ours = (total >= SEEN) & (inside >= AGREE * total)
        if ours.sum() < FEWEST: sys.exit('No single thing stands out in these photos.')
        center, radius = middle(xyz[ours], inside[ours].astype(float))
        ours &= np.linalg.norm(xyz - center, axis=1) <= radius
        print(f'the thing: {ours.sum()} points, {radius:.3f} across half, at {center.round(3)}')

        def write(i):
            name, cut = order[i], read(i)
            height, width = cut.shape
            (spot,), (depth,) = place(name, center[None])
            reach = radius / depth * cameras[poses[name][2]]['fx'] if depth > radius else 0
            ball = cv2.circle(np.zeros_like(cut), tuple(spot.astype(int).tolist()), round(reach), 1, -1) if 0 < reach < 1e4 and np.abs(spot).max() < 3e4 else np.zeros_like(cut)
            count, pieces, stats, _ = cv2.connectedComponentsWithStats(cut)
            in_ball = np.bincount(pieces[ball > 0], minlength=count)
            mine = in_ball > .7 * stats[:, cv2.CC_STAT_AREA]
            mine[0] = False
            if mine.any(): mine &= stats[:, cv2.CC_STAT_AREA] > .02 * stats[mine, cv2.CC_STAT_AREA].max()
            kept = mine[pieces].astype(np.uint8)
            points = place(name, xyz[np.intersect1d(seen_by[name], np.flatnonzero(ours))])[0]
            label = np.where(ball > 0, IGNORE, EMPTY).astype(np.uint8)  # nothing found where the thing should be: this photo can't say
            if kept.any():
                ys, xs = np.nonzero(kept)
                size = len(ys) ** .5
                around = cv2.convexHull(np.concatenate([np.stack([xs, ys], 1), points]).astype(np.int32))
                near = cv2.fillConvexPoly(np.zeros_like(cut), around, 1)
                rim = 2 * round(RIM * size) + 1
                near = cv2.dilate(near, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (rim, rim)))
                label = np.where(near > 0, IGNORE, EMPTY).astype(np.uint8)
                label[kept > 0] = KEEP
            cv2.imencode('.png', label, [cv2.IMWRITE_PNG_COMPRESSION, 1])[1].tofile(out / f'{name}.png')
            return kept.any()

        out.mkdir(parents=True, exist_ok=True)
        (out / 'thing.json').write_text(json.dumps(dict(center=center.tolist(), radius=radius)))
        print(sum(pool.map(write, range(len(order)))), 'of', len(order), 'photos show it')


if __name__ == '__main__': alone(*sys.argv[1:])
