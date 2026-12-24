"""Takes the smoke off the map of one thing: faint splats beside it that the training left there, mostly the colour of a hand or a table.

clean.py <map.ply> <map.spz> <model> <masks>   Writes both files anew. The masks are the ones the map was trained with.

What belongs to the thing lies on its cut-out from everywhere, and smoke only from some sides. A part that a hand often covers is on fewer
cut-outs too, so each splat is held against the solid ones next to it.
"""
import os
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
os.environ['OPENBLAS_NUM_THREADS'] = '1'  # with more, NumPy crashes or hangs when several threads multiply large tables
import cv2
import numpy as np
from scipy.spatial import cKDTree
sys.path[:0] = [str(Path(__file__).resolve().parent), str(Path(__file__).resolve().parent / 'perf' / 'src')]
import files
import scene

PHOTOS = 400   # are enough
GROWN = .0285  # Spirula makes every cut-out this much of its size too wide, all around
SOLID = .5     # opacity
BESIDE = 16    # solid splats to compare with
SHARE = .6     # of how often those are on the cut-out


def often(points, model, masks):
    """In what share of the photos that have it in view each point lies on the cut-out, without the margin around it."""
    cameras, poses, *_ = scene.read_model(model)
    names = [name for name in sorted(poses) if (Path(masks) / f'{name}.png').exists()]

    def look(name):
        (R, t, camera), mask = poses[name], cv2.imdecode(np.fromfile(Path(masks) / f'{name}.png', np.uint8), cv2.IMREAD_GRAYSCALE)
        c, view = cameras[camera], points @ R.T + t
        small, depth = mask.shape[1] / c['width'], np.maximum(view[:, 2], 1e-6)
        x, y = ((view[:, i] / depth * c[f] + c[m]) * small for i, f, m in ((0, 'fx', 'cx'), (1, 'fy', 'cy')))
        seen = (view[:, 2] > 0) & (x >= 0) & (y >= 0) & (x < mask.shape[1]) & (y < mask.shape[0])
        thing = cv2.copyMakeBorder((mask >= 250).astype(np.uint8), 1, 1, 1, 1, cv2.BORDER_REPLICATE)  # one that runs out of the photo has no edge there
        inside = cv2.distanceTransform(thing, cv2.DIST_L2, 5)[1:-1, 1:-1] > GROWN * cv2.countNonZero(thing) ** .5
        on = np.zeros(len(points), bool)
        on[seen] = inside[y[seen].astype(int), x[seen].astype(int)]
        return on, seen

    on, seen = np.zeros(len(points)), np.zeros(len(points))
    with ThreadPoolExecutor(8) as pool:
        for a, b in pool.map(look, names[::max(1, len(names) // PHOTOS)]): on += a; seen += b
    return on / np.maximum(seen, 1)


def clean(ply, spz, model, masks):
    raw = Path(ply).read_bytes()
    start = raw.index(b'end_header\n') + 11
    names = raw[:start].count(b'property float')
    table = np.frombuffer(raw, '<f4', offset=start).reshape(-1, names)
    points, solid = table[:, :3].astype(float), 1 / (1 + np.exp(-table[:, -8])) > SOLID
    if solid.sum() < BESIDE: return print('too few solid splats to tell')
    share = often(points, model, masks)
    _, beside = cKDTree(points[solid]).query(points, BESIDE, workers=-1)
    keep = share >= SHARE * np.median(share[solid][beside], 1)
    table, n = table[keep], keep.sum()
    rest = table[:, 9:-8].reshape(n, 3, -1).transpose(0, 2, 1).reshape(n, -1)
    parts = table[:, :3], table[:, -7:-4], table[:, -4:], table[:, -8], table[:, 6:9], rest
    files.write_ply(ply, *parts)
    files.write_spz(spz, *parts)
    print(f'{len(keep) - n} of {len(keep)} splats were smoke')


if __name__ == '__main__': clean(*sys.argv[1:])
