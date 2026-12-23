"""Extra starting points from stereo matches between neighbouring photos. Adapted from PERF-GS (BSD-3, Electronic Arts)."""
import cv2
import numpy as np
from trainer.data.stereo import _intrinsics, _matched_pixels


def pairs(R, t, lens, anchors, extent):
    """For each anchor photo, its two best neighbours with the same lens: one to match against, one to check the result with."""
    centers = -np.einsum('nji,nj->ni', R, t)
    for anchor in anchors:
        offsets = (centers - centers[anchor]) @ R[anchor].T
        lateral = np.abs(offsets[:, :2]).max(1)
        alignment = R[:, 2] @ R[anchor, 2]
        good = np.flatnonzero((lateral > .01 * extent) & (lateral > np.abs(offsets[:, 2])) & (alignment > .86) & (lens == lens[anchor]))
        if len(good) < 2: continue
        cost = np.abs(lateral[good] / extent - .06) + 2 * (1 - alignment[good])
        yield anchor, *good[np.argsort(cost)[:2]]


def triangulate(R, t, projection, size, images, anchor, partner, check, extent):
    """Points in the world, their colours and starting sizes, seen by all three photos."""
    centers = {i: -R[i].T @ t[i] for i in (anchor, partner, check)}
    K = _intrinsics(projection, *size)
    offset = R[anchor] @ (centers[partner] - centers[anchor])
    axis = np.argmax(np.abs(offset[:2]))
    a, b = (anchor, partner) if offset[axis] > 0 else (partner, anchor)
    baseline = R[b] @ (centers[a] - centers[b])
    ra, rb, pa, pb, *_ = cv2.stereoRectify(K, None, K, None, size, R[b] @ R[a].T, baseline[:, None], alpha=-1)
    axis = np.argmax(np.abs(pb[:2, 3]))
    if not np.isfinite(pa).all() or not np.isfinite(pb).all() or pb[axis, 3] >= 0: return None
    def rectify(i, turn, project):
        maps = cv2.initUndistortRectifyMap(K, None, turn, project, size, cv2.CV_32FC1)
        return cv2.remap(images[i], *maps, cv2.INTER_LINEAR).swapaxes(0, axis)
    left, right = rectify(a, ra, pa), rectify(b, rb, pb)
    u, v, d = _matched_pixels(left[..., :3].copy(), right[..., :3].copy())
    used = left[v, u, 3] > 230
    u, v, d = u[used], v[used], d[used]
    z = -pb[axis, 3] / d
    x, y = (u, v) if axis == 0 else (v, u)
    world = (np.stack([(x - pa[0, 2]) * z / pa[0, 0], (y - pa[1, 2]) * z / pa[1, 1], z], 1) @ ra) @ R[a] + centers[a]
    seen = world @ R[check].T + t[check]
    uv = np.rint(seen[:, :2] / np.maximum(seen[:, 2:], 1e-6) * [K[0, 0], K[1, 1]] + K[:2, 2])
    ok = (seen[:, 2] > 0) & (uv > 0).all(1) & (uv < np.subtract(size, 1)).all(1) & (z < 20 * extent)
    tx, ty = uv[ok].astype(int).T
    rgb = left[v, u, :3]
    ok[ok] = np.abs(images[check][ty, tx, :3].astype(np.float32) - rgb[ok]).mean(1) < 18
    return world[ok], rgb[ok] / 255, z[ok] * 1.5 / pa[0, 0]
