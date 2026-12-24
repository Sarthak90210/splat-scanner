"""Pulls a bent model of something held in the hand straight. Its front and back only meet at thin sides, and when few photos tie
them there, the two tilt apart like the covers of a book. The photos of each cover fit each other, so ordinary adjusting leaves it that way.

straighten.py <model> <photos.db> <out>
Every match says that a spot in one photo is a spot in another. Each photo gets a small turn and move of its own, until those spots
meet. Matches that agree with no others count less and less. Writes the model with the new places of its photos. Its points are the old ones.
"""
import shutil
import sqlite3
import struct
import sys
from pathlib import Path
import numpy as np
from scipy.linalg import cho_factor, cho_solve
sys.path[:0] = [str(Path(__file__).resolve().parent), str(Path(__file__).resolve().parent / 'perf' / 'src')]
from scene import rotation

PAIR = 2147483647    # COLMAP names a pair of photos by one number: the smaller id times this, plus the larger one
FEWEST = 15          # matches of a pair that fits
MOST = 30            # matches of one pair that are looked at
WIDE, NARROW = .5, .02  # how far apart two spots may be and still pull on each other, as a share of the thing's size: at first, and at last
STEPS = 18
NONE = 2 ** 64 - 1


def quaternion(R):
    k = np.array([[R[0, 0] - R[1, 1] - R[2, 2], 0, 0, 0],
                  [R[0, 1] + R[1, 0], R[1, 1] - R[0, 0] - R[2, 2], 0, 0],
                  [R[0, 2] + R[2, 0], R[1, 2] + R[2, 1], R[2, 2] - R[0, 0] - R[1, 1], 0],
                  [R[2, 1] - R[1, 2], R[0, 2] - R[2, 0], R[1, 0] - R[0, 1], R.trace()]])
    q = np.linalg.eigh(k)[1][[3, 0, 1, 2], 3]
    return q if q[0] >= 0 else -q


def turns(w):
    """Rotation matrices for these axes, each as long as its angle."""
    angle = np.linalg.norm(w, axis=1)
    x, y, z = (w / np.maximum(angle, 1e-12)[:, None]).T
    o = np.zeros_like(x)
    k = np.stack([o, -z, y, z, o, -x, -y, x, o], 1).reshape(-1, 3, 3)
    return np.eye(3) + np.sin(angle)[:, None, None] * k + (1 - np.cos(angle))[:, None, None] * (k @ k)


def read_photos(data):
    """Id -> where its record starts, its pose, and the 3D point of each feature."""
    photos, at = {}, 8
    for _ in range(struct.unpack_from('<Q', data)[0]):
        number, *pose = struct.unpack_from('<i7d', data, at)
        end = data.index(b'\0', at + 64) + 9
        count, = struct.unpack_from('<Q', data, end - 8)
        photos[number] = at, rotation(pose[:4]), np.array(pose[4:]), np.frombuffer(bytes(data[end:end + 24 * count]), '<u8')[2::3]
        at = end + 24 * count
    return photos


def read_points(data):
    count, at = struct.unpack_from('<Q', data)[0], 8
    ids, xyz = np.zeros(count, np.uint64), np.zeros((count, 3))
    for i in range(count):
        ids[i], *xyz[i] = struct.unpack_from('<Q3d', data, at)
        at += 51 + 8 * struct.unpack_from('<Q', data, at + 43)[0]
    order = np.argsort(ids)
    return ids[order], xyz[order]


def shared_spots(photos, database, ids, xyz):
    """For every match between two photos: where each of them has that spot. Also the pairs, and where the matches of each start."""
    place, pick = {number: i for i, number in enumerate(photos)}, np.random.default_rng(0)
    one, two, pairs, starts, total = [], [], [], [], 0
    for pair, rows, data in sqlite3.connect(database).execute('SELECT pair_id, rows, data FROM two_view_geometries WHERE rows >= ?', (FEWEST,)):
        a, b = divmod(pair, PAIR)
        if a not in photos or b not in photos: continue
        match = np.frombuffer(data, '<u4').reshape(rows, 2)
        p, q = photos[a][3][match[:, 0]], photos[b][3][match[:, 1]]
        good = np.flatnonzero((p != NONE) & (q != NONE))
        if len(good) < FEWEST // 2: continue
        if len(good) > MOST: good = pick.choice(good, MOST, replace=False)
        one.append(xyz[np.searchsorted(ids, p[good])])
        two.append(xyz[np.searchsorted(ids, q[good])])
        pairs.append((place[a], place[b]))
        starts.append(total)
        total += len(good)
    return np.concatenate(one), np.concatenate(two), np.array(pairs), np.array(starts)


def straighten(model, database, out):
    model, out = Path(model), Path(out)
    data = bytearray((model / 'images.bin').read_bytes())
    photos = read_photos(data)
    ids, xyz = read_points((model / 'points3D.bin').read_bytes())
    middle = np.median(xyz, 0)
    size = np.percentile(np.linalg.norm(xyz - middle, axis=1), 90)
    one, two, pairs, starts = shared_spots(photos, database, ids, (xyz - middle) / size)
    n = len(photos)
    a, b = pairs.T
    i, j = np.repeat(pairs, np.diff(np.append(starts, len(one))), 0).T
    turn, move = np.tile(np.eye(3), (n, 1, 1)), np.zeros((n, 3))
    reach = WIDE

    def slopes(y):  # how a spot moves when its photo turns or moves a little
        o, l = np.zeros(len(y)), np.ones(len(y))
        x, y, z = y.T
        return np.stack([o, z, -y, l, o, o, -z, o, x, o, l, o, y, -x, o, o, o, l], 1).reshape(-1, 3, 6)

    # Least squares, again and again. Two photos that share a 3D point hold on to each other the same way as two that should have shared it.
    for step in range(STEPS):
        at, to = (np.einsum('kab,kb->ka', turn[k], spot) + move[k] for k, spot in ((i, one), (j, two)))
        off = at - to
        apart = (off * off).sum(1)
        weight = (reach ** 2 / (reach ** 2 + apart)) ** 2
        sa, sb = slopes(at), slopes(to)
        wa, wb = sa * weight[:, None, None], sb * weight[:, None, None]
        block = lambda x, y: np.add.reduceat(x.transpose(0, 2, 1) @ y, starts)
        pull = lambda x: np.add.reduceat(np.einsum('kra,kr->ka', x, off), starts)
        whole, force = np.zeros((n, n, 6, 6)), np.zeros((n, 6))
        cross = block(wa, sb)
        for row, column, part in ((a, a, block(wa, sa)), (b, b, block(wb, sb)), (a, b, -cross), (b, a, -cross.transpose(0, 2, 1))): np.add.at(whole, (row, column), part)
        np.add.at(force, a, pull(wa))
        np.add.at(force, b, -pull(wb))
        whole = whole.transpose(0, 2, 1, 3).reshape(6 * n, 6 * n)
        whole[np.diag_indices(6 * n)] += 1e-3 * whole.diagonal().mean()  # all photos together may stand anywhere, and this keeps them here
        change = -cho_solve(cho_factor(whole, overwrite_a=True, check_finite=False), force.ravel(), check_finite=False).reshape(n, 6)
        more = turns(change[:, :3])
        turn, move = more @ turn, np.einsum('kab,kb->ka', more, move) + change[:, 3:]
        if step in (0, STEPS - 1): print(f'{(apart < NARROW ** 2).mean():.1%} of the matches meet')
        reach = max(NARROW, reach * .75)

    angles = np.degrees(np.arccos(np.clip((np.trace(turn, axis1=1, axis2=2) - 1) / 2, -1, 1)))
    print(f'{n} photos, {len(pairs)} pairs, turned by {np.median(angles):.1f} degrees, at most {angles.max():.1f}')
    for (at, R, t, _), Q, shift in zip(photos.values(), turn, move):
        new = R @ Q.T
        struct.pack_into('<7d', data, at + 4, *quaternion(new), *(t - new @ (shift * size + middle - Q @ middle)))
    shutil.rmtree(out, ignore_errors=True)
    out.mkdir(parents=True)
    (out / 'images.bin').write_bytes(data)
    for name in ('cameras.bin', 'points3D.bin'): shutil.copy(model / name, out)


if __name__ == '__main__': straighten(*sys.argv[1:])
