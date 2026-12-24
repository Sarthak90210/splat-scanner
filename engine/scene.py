"""Reads a COLMAP model, keeps its frame steady between updates, and loads photos ready for training."""
import struct
from pathlib import Path
import cv2
import numpy as np
from trainer.data.colmap import _calibrate_camera_view, _parse_cameras_bin, _projection_matrix, _srgb_colors_to_sh0
from trainer.data.dataset import Camera
from scipy.spatial import cKDTree

EMPTY, KEEP = 128, 250  # masks: below EMPTY is ignored, from KEEP on is the subject, between is known to be empty
ALPHA = np.uint8([0] * EMPTY + [190] * (KEEP - EMPTY) + [255] * (256 - KEEP))
SHOWN = np.uint8([255] * EMPTY + [0] * (KEEP - EMPTY) + [255] * (256 - KEEP))


def read_model(folder):
    """Cameras, photos by name as (R, t, camera id), and points as positions, colours, and who sees them: pairs of point and photo."""
    folder = Path(folder)
    cameras = _parse_cameras_bin(folder / 'cameras.bin')
    data = (folder / 'images.bin').read_bytes()
    poses, names, at = {}, {}, 8
    for _ in range(struct.unpack_from('<Q', data)[0]):
        number, *q, x, y, z, camera = struct.unpack_from('<i7di', data, at)
        end = data.index(b'\0', at + 64)
        name = data[at + 64:end].decode()
        at = end + 9 + 24 * struct.unpack_from('<Q', data, end + 1)[0]
        poses[name] = (rotation(q), np.array([x, y, z]), camera)
        names[number] = name
    data = (folder / 'points3D.bin').read_bytes()
    count, at = struct.unpack_from('<Q', data)[0], 8
    xyz, rgb, seen = np.zeros((count, 3)), np.zeros((count, 3)), []
    for i in range(count):
        *xyz[i], r, g, b, _, length = struct.unpack_from('<8x3d3BdQ', data, at)
        rgb[i] = r, g, b
        seen.append(np.frombuffer(data, '<i4', 2 * length, at + 51)[::2])
        at += 51 + 8 * length
    return cameras, poses, names, xyz, rgb / 255, (np.repeat(np.arange(count), [len(s) for s in seen]), np.concatenate(seen))


def rotation(q):
    w, x, y, z = np.array(q) / np.linalg.norm(q)
    return np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
                     [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
                     [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)]])


def align(before, after):
    """The similarity (s, Q, move) that takes the frame of `after` to the frame of `before`, from the photos in both."""
    shared = [name for name in after if name in before]
    if len(shared) < 3: return None
    old = np.array([-before[n][0].T @ before[n][1] for n in shared])
    new = np.array([-after[n][0].T @ after[n][1] for n in shared])
    # Every photo votes for the turn between the frames. That also works when the photos were taken along a line.
    u, _, v = np.linalg.svd(sum(before[n][0].T @ after[n][0] for n in shared))
    Q = u @ np.diag([1, 1, np.linalg.det(u @ v)]) @ v
    keep = np.ones(len(shared), bool)
    for _ in range(3):  # a photo that was placed anew elsewhere must not pull the rest along
        a, b = old[keep], new[keep] @ Q.T
        da, db = a - a.mean(0), b - b.mean(0)
        s = (da * db).sum() / max((db * db).sum(), 1e-12)
        move = a.mean(0) - s * b.mean(0)
        miss = np.linalg.norm(old - (s * new @ Q.T + move), axis=1)
        keep = miss <= max(3 * np.median(miss), 1e-9)
    return s, Q, move


def move_pose(pose, frame):
    R, t, camera = pose
    s, Q, move = frame
    R = R @ Q.T
    return R, s * t - R @ move, camera


class Lens:
    """One COLMAP camera at training size: its projection, and how to straighten its photos."""
    def __init__(self, camera, width, height):
        fx, fy, cx, cy, self.maps = _calibrate_camera_view(camera, width, height)
        self.projection = _projection_matrix(fx=fx, fy=fy, cx=cx, cy=cy, width=width, height=height).astype(np.float32)
        self.size = (width, height)
        self.focal = fx

    def camera(self, R, t):
        view = np.eye(4, dtype=np.float32)
        view[:3, :3], view[:3, 3] = R, t
        return Camera(view_matrix=view, proj_matrix=self.projection, image_size=self.size)

    def load(self, photo, mask, faint=0, trim=None):
        """The photo as RGBA. Alpha says what each pixel is for: 0 ignore, 190 empty, 255 keep. Without a mask everything is kept.
        With `faint` (up to 63 of 255), hidden pixels count that much. Photos that see behind a person win, and where none does, the person beats noise.
        `trim` is for a thing on its own: hidden pixels count as empty, and that share of its size comes off its edge, because cut-outs come out that much too wide."""
        width, height = self.size
        image = cv2.cvtColor(cv2.imdecode(np.fromfile(photo, np.uint8), cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION), cv2.COLOR_BGR2RGB)
        if image.shape[1::-1] != self.size: image = cv2.resize(image, self.size, interpolation=cv2.INTER_AREA)
        if self.maps: image = cv2.remap(image, *self.maps, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
        out = cv2.cvtColor(image, cv2.COLOR_RGB2RGBA)
        if mask is not None and mask.exists():
            label = cv2.imdecode(np.fromfile(mask, np.uint8), cv2.IMREAD_GRAYSCALE)
            if label.shape[1::-1] != self.size: label = cv2.resize(label, self.size, interpolation=cv2.INTER_NEAREST)
            if self.maps: label = cv2.remap(label, *self.maps, cv2.INTER_NEAREST, borderMode=cv2.BORDER_CONSTANT)
            shown = cv2.LUT(label, SHOWN)
            if trim is not None:
                shown = cv2.compare(label, KEEP, cv2.CMP_GE)
                edge = 2 * round(trim * cv2.countNonZero(shown) ** .5) + 1
                inside = cv2.erode(shown, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (edge, edge)))
                label[shown > inside] = 0
                shown = inside
            out = cv2.bitwise_and(out, out, mask=shown)
            alpha = cv2.LUT(label, ALPHA)
            if faint: alpha[label < EMPTY] = faint
            cv2.mixChannels([alpha], [out], [0, 3])
        return out


def seeds(xyz, rgb, radius, opacity=.1):
    n = len(xyz)
    return dict(means=xyz.astype(np.float32), log_scales=np.repeat(np.log(np.maximum(radius, 1e-7))[:, None], 3, 1).astype(np.float32),
                rot_quats=np.tile(np.float32([1, 0, 0, 0]), (n, 1)), opacities=np.full(n, opacity, np.float32),
                color_logits=_srgb_colors_to_sh0(rgb.astype(np.float32)))


def spacing(xyz, among):
    """How far each point's three nearest neighbours are, which is how big its splat starts."""
    near = cKDTree(among).query(xyz, k=min(4, len(among)), workers=2)[0][:, 1:]
    return np.sqrt(np.maximum((near ** 2).mean(1), 1e-7))


def join(*groups):
    groups = [g for g in groups if g is not None and len(g['means'])]
    return {k: np.concatenate([g[k] for g in groups]) for k in groups[0]} if groups else None
