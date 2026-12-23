"""Writes splats as PLY and SPZ, in the frame of the latest cameras."""
import gzip
import os
import struct
import numpy as np


def bake(means, log_scales, quats, opacity, sh0, rest, smooth, frame):
    """Splats as any viewer expects them: the training-time smoothing filter folded in, moved to the outside frame."""
    if smooth is not None:
        area = np.exp(2 * log_scales)
        grown = area + smooth[:, None] ** 2
        shown = np.exp(-np.logaddexp(0, -opacity)) * np.sqrt((area / grown).prod(1))
        opacity = np.log(np.clip(shown, 1e-6, 1 - 1e-6) / (1 - np.clip(shown, 1e-6, 1 - 1e-6)))
        log_scales = .5 * np.log(grown)
    if frame is not None:  # worker = s Q outside + move, so go the other way
        s, Q, move = frame
        means = (means - move) @ Q / s
        log_scales = log_scales - np.log(s)
        quats = turn_quats(Q.T, quats)
        if rest is not None and rest.shape[1] and np.arccos(np.clip((np.trace(Q) - 1) / 2, -1, 1)) > .002: rest = turn_colors(Q.T, rest)
    return means.astype(np.float32), log_scales.astype(np.float32), quats.astype(np.float32), opacity.astype(np.float32), sh0, rest


def turn_quats(R, q):
    a = np.sqrt(np.maximum(0, 1 + np.array([R[0, 0] + R[1, 1] + R[2, 2], R[0, 0] - R[1, 1] - R[2, 2], R[1, 1] - R[0, 0] - R[2, 2], R[2, 2] - R[0, 0] - R[1, 1]]))) / 2
    k = int(np.argmax(a))
    w, x, y, z = {0: lambda: (a[0], (R[2, 1] - R[1, 2]) / 4 / a[0], (R[0, 2] - R[2, 0]) / 4 / a[0], (R[1, 0] - R[0, 1]) / 4 / a[0]),
                  1: lambda: ((R[2, 1] - R[1, 2]) / 4 / a[1], a[1], (R[0, 1] + R[1, 0]) / 4 / a[1], (R[0, 2] + R[2, 0]) / 4 / a[1]),
                  2: lambda: ((R[0, 2] - R[2, 0]) / 4 / a[2], (R[0, 1] + R[1, 0]) / 4 / a[2], a[2], (R[1, 2] + R[2, 1]) / 4 / a[2]),
                  3: lambda: ((R[1, 0] - R[0, 1]) / 4 / a[3], (R[0, 2] + R[2, 0]) / 4 / a[3], (R[1, 2] + R[2, 1]) / 4 / a[3], a[3])}[k]()
    M = np.array([[w, -x, -y, -z], [x, w, -z, y], [y, z, w, -x], [z, -y, x, w]])
    return q @ M.T


def harmonics(d):
    x, y, z = d.T
    return np.stack([-.48860251 * y, .48860251 * z, -.48860251 * x,
        1.09254843 * x * y, -1.09254843 * y * z, .31539156 * (3 * z * z - 1), -1.09254843 * x * z, .54627422 * (x * x - y * y),
        -.59004359 * y * (3 * x * x - y * y), 2.89061144 * x * y * z, -.4570458 * y * (5 * z * z - 1), .37317633 * z * (5 * z * z - 3),
        -.4570458 * x * (5 * z * z - 1), 1.44530572 * z * (x * x - y * y), -.59004359 * x * (x * x - 3 * y * y)], 1)


def turn_colors(R, rest):
    """View-dependent colour of splats turned by R. rest is (n, coefficients * 3), rgb together."""
    count = rest.shape[1] // 3
    d = np.random.default_rng(0).normal(size=(200, 3))
    d /= np.linalg.norm(d, axis=1, keepdims=True)
    # The turned splat must look from R d as the old one looked from d. Each degree only mixes with itself.
    before, after = harmonics(d)[:, :count], harmonics(d @ R.T)[:, :count]
    mix = np.zeros((count, count))
    for a, b in ((0, 3), (3, 8), (8, 15)):
        if b <= count: mix[a:b, a:b] = np.linalg.lstsq(after[:, a:b], before[:, a:b], rcond=None)[0]
    return rest @ np.kron(mix, np.eye(3)).T.astype(np.float32)


def write_ply(path, means, log_scales, quats, opacity, sh0, rest):
    n, extra = len(means), 0 if rest is None else rest.shape[1]
    names = ['x', 'y', 'z', 'nx', 'ny', 'nz', 'f_dc_0', 'f_dc_1', 'f_dc_2', *(f'f_rest_{i}' for i in range(extra)),
             'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3']
    table = np.zeros((n, len(names)), '<f4')
    table[:, :3], table[:, 6:9] = means, sh0
    if extra: table[:, 9:9 + extra] = rest.reshape(n, -1, 3).transpose(0, 2, 1).reshape(n, extra)
    table[:, 9 + extra], table[:, 10 + extra:13 + extra], table[:, 13 + extra:] = opacity, log_scales, quats
    header = 'ply\nformat binary_little_endian 1.0\n' + f'element vertex {n}\n' + ''.join(f'property float {name}\n' for name in names) + 'end_header\n'
    with open(path + '.part', 'wb') as f:
        f.write(header.encode())
        table.tofile(f)
    os.replace(path + '.part', path)


def read_ply(path, floats):
    """Splats written by write_ply, as a start for training, with room for `floats` numbers of view-dependent colour."""
    with open(path, 'rb') as f:
        lines = iter(f.readline, b'end_header\n')
        names = [line.split()[2].decode() for line in lines if line.startswith(b'property')]
        table = np.fromfile(f, '<f4').reshape(-1, len(names))
    column = {name: i for i, name in enumerate(names)}
    pick = lambda *wanted: table[:, [column[name] for name in wanted]]
    extra = sum(name.startswith('f_rest_') for name in names)
    rest = np.zeros((len(table), floats), np.float32)
    some = pick(*(f'f_rest_{i}' for i in range(extra))).reshape(len(table), 3, -1).transpose(0, 2, 1).reshape(len(table), extra)[:, :floats]
    rest[:, :some.shape[1]] = some
    return dict(means=pick('x', 'y', 'z'), log_scales=pick('scale_0', 'scale_1', 'scale_2'), rot_quats=pick('rot_0', 'rot_1', 'rot_2', 'rot_3'),
                opacities=1 / (1 + np.exp(-pick('opacity')[:, 0])), color_logits=pick('f_dc_0', 'f_dc_1', 'f_dc_2'), features_rest=rest)


def write_spz(path, means, log_scales, quats, opacity, sh0, rest, level=1):
    """SPZ version 3, in COLMAP axes like Spirula's own export. It stores positions up to 2,000 units out, so splats further than that are left out."""
    near = (np.abs(means) < 2000).all(1) & np.isfinite(means).all(1)
    if not near.all(): means, log_scales, quats, opacity, sh0 = (v[near] for v in (means, log_scales, quats, opacity, sh0)); rest = None if rest is None else rest[near]
    n, count = len(means), 0 if rest is None else rest.shape[1] // 3
    byte = lambda v: np.clip(np.rint(v), 0, 255).astype(np.uint8)
    fixed = np.rint(means * 4096).astype('<i4')
    q = quats / np.linalg.norm(quats, axis=1, keepdims=True)
    q = q[:, [1, 2, 3, 0]]
    biggest = np.abs(q).argmax(1)
    q = np.where((q[np.arange(n), biggest] < 0)[:, None], -q, q)
    packed = biggest.astype(np.uint32)
    for i in range(4):
        use = biggest != i
        size = np.minimum(np.rint(np.abs(q[:, i]) * np.sqrt(2) * 511), 511).astype(np.uint32)
        packed = np.where(use, packed << 10 | (q[:, i] < 0).astype(np.uint32) << 9 | size, packed)
    parts = [struct.pack('<IIIBBBB', 0x5053474e, 3, n, {0: 0, 3: 1, 8: 2, 15: 3}[count], 12, 0, 0),
             fixed.view(np.uint8).reshape(n, 3, 4)[:, :, :3].tobytes(), byte(255 / (1 + np.exp(-opacity))).tobytes(),
             byte((sh0 * .15 + .5) * 255).tobytes(), byte((log_scales + 10) * 16).tobytes(), packed.astype('<u4').tobytes()]
    if count:
        coarse = np.repeat(np.int16([8] * 3 + [16] * (count - 3)), 3)  # powers of two, so rounding down is masking
        q8 = np.rint(rest * np.float32(128)).clip(-1000, 1000).astype(np.int16) + np.int16(128)
        parts.append(((q8 + coarse // 2) & -coarse).clip(0, 255).astype(np.uint8).tobytes())
    with gzip.open(path + '.part', 'wb', compresslevel=level) as f: f.write(b''.join(parts))
    os.replace(path + '.part', path)
