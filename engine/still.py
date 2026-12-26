"""Takes things that lie around out of the cut-outs of something held in the hand. The phone stands still, so a keyboard
on the table looks the same in photos from all over the scan. What is turned in the hand does not.

still.py <photos> <batch> <cut-outs>   the batch is some of the photos, and the cut-outs are theirs, in the same order
"""
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import cv2
import numpy as np

PHOTOS = 24  # to compare with, from all over the scan
ALIKE = .8  # from this correlation on, a piece looks the same
OFTEN = .25  # share of the photos. A keyboard got .87, a watch and a circuit board that were turned at most .08
SMALLEST = 20  # pixels, at a quarter of the size

photos, batch, cuts = map(Path, sys.argv[1:])


def look(file):
    return cv2.imdecode(np.fromfile(file, np.uint8), cv2.IMREAD_REDUCED_GRAYSCALE_4)


def even(values):
    values = values - values.mean(-1, keepdims=True, dtype=np.float32)
    return values / (np.linalg.norm(values, axis=-1, keepdims=True) + 1e-6)


def pieces(photo, cut):
    image = look(photo)
    small = cv2.resize(cv2.imread(str(cut), cv2.IMREAD_GRAYSCALE), image.shape[::-1], interpolation=cv2.INTER_NEAREST)
    count, parts, stats, _ = cv2.connectedComponentsWithStats((small > 127).astype(np.uint8))
    still = []
    for i in range(1, count):
        if stats[i, cv2.CC_STAT_AREA] < SMALLEST: continue
        around = cv2.dilate((parts == i).astype(np.uint8), np.ones((7, 7), np.uint8)) > 0  # its outline tells the most
        if (even(others[:, around]) @ even(image[around]) > ALIKE).mean() > OFTEN: still.append(i)
    return parts, still, stats[:, cv2.CC_STAT_AREA]


def clear(cut, parts, still, areas):
    shared = np.bincount(parts[ground], minlength=len(areas))
    lies = (shared * 2 > areas) | (shared * 2 > ground.sum())  # also what is too small to tell, and what has grown together with it
    lies[still] = True
    lies[0] = False
    whole = cv2.imread(str(cut), cv2.IMREAD_GRAYSCALE)
    whole[cv2.resize(lies[parts].astype(np.uint8), whole.shape[::-1], interpolation=cv2.INTER_NEAREST) > 0] = 0
    cv2.imwrite(str(cut), whole)


names, cuts, every = (sorted(folder.iterdir()) for folder in (batch, cuts, photos))
with ThreadPoolExecutor(8) as pool:
    some = [every[i] for i in np.linspace(0, len(every) - 1, min(PHOTOS, len(every))).astype(int)]
    shape = look(names[0]).shape
    others = [other for other in pool.map(look, some) if other.shape == shape]
    if len(others) < PHOTOS / 2: sys.exit()  # too early to tell
    others = np.stack(others)
    found = list(pool.map(pieces, names, cuts))
    ground = np.mean([np.isin(parts, still) for parts, still, _ in found], 0) > .1  # it is not cut out of every photo
    # Something that turns on the spot can look still too. It only counts as lying around next to something that moves.
    if any(still for _, still, _ in found) and any(np.delete(areas, [0, *still]).max(initial=0) > shape[0] * shape[1] * .002 for _, still, areas in found):
        list(pool.map(clear, cuts, *zip(*found)))
        print(f'Something stands still in {sum(bool(still) for _, still, _ in found)} of {len(names)} photos')
