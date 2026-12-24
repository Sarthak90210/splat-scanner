"""Makes a 3D model as sharp as the map it came from. The surface comes out a little fat, and its colours are a blur of many photos.

paint.py <model.glb> <map.ply> <COLMAP model folder>   Draws the map from the sides the photos were taken from, pulls the surface back to
the outline seen there, and paints it with the colours seen there.
"""
import json
import struct
import sys
from pathlib import Path

here = Path(__file__).resolve().parent
sys.path[:0] = [str(here), str(here / 'perf' / 'src')]
import cv2
import numpy as np
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
import files
import scene

VIEWS = 40
SIDE = 1700     # pixels of each view
ANGLE = 40      # degrees
COARSE = 4      # the outline is followed on a picture this many times smaller
ROUNDS = 8      # of pulling
SCRAP = 5       # what sticks out further than this many edge lengths is no part of the thing
FACING = 8      # how strongly a view from straight ahead wins over one from the side
PAIRS = 24_000_000  # room for each splat in each tile it touches. Drawn this large, they touch many
KIND = {5123: '<u2', 5125: '<u4', 5126: '<f4'}
WIDE = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3}


def unit(v): return v / (np.linalg.norm(v, axis=-1, keepdims=True) + 1e-12)


class Model:
    """A GLB with one mesh and one picture, which is the last thing in the file."""
    def __init__(self, file):
        raw = open(file, 'rb').read()
        length = struct.unpack_from('<I', raw, 12)[0]
        self.doc, self.body = json.loads(raw[20:20 + length]), bytearray(raw[28 + length:])
        part = self.doc['meshes'][0]['primitives'][0]
        self.at = dict(points=part['attributes']['POSITION'], corners=part['attributes']['TEXCOORD_0'], faces=part['indices'])
        self.points, self.corners, self.faces = (self.read(self.at[name]) for name in ('points', 'corners', 'faces'))
        self.faces = self.faces.reshape(-1, 3).astype(np.int64)
        self.picture = self.doc['bufferViews'][self.doc['images'][0]['bufferView']]
        start = self.picture.get('byteOffset', 0)
        self.size = cv2.imdecode(np.frombuffer(self.body, np.uint8, self.picture['byteLength'], start), cv2.IMREAD_COLOR).shape[0]

    def spot(self, index):
        accessor = self.doc['accessors'][index]
        return accessor, self.doc['bufferViews'][accessor['bufferView']].get('byteOffset', 0) + accessor.get('byteOffset', 0)

    def read(self, index):
        accessor, start = self.spot(index)
        wide = WIDE[accessor['type']]
        return np.frombuffer(bytes(self.body), KIND[accessor['componentType']], accessor['count'] * wide, start).reshape(-1, wide)

    def write(self, file, points, faces, picture):
        for name, values in (('points', points), ('faces', faces)):
            accessor, start = self.spot(self.at[name])
            data = values.astype(KIND[accessor['componentType']]).tobytes()
            self.body[start:start + len(data)] = data
            if name == 'points': accessor.update(min=points.min(0).tolist(), max=points.max(0).tolist())
            else: accessor['count'] = faces.size
        jpeg = cv2.imencode('.jpg', picture, [cv2.IMWRITE_JPEG_QUALITY, 93])[1].tobytes()
        body = bytes(self.body[:self.picture.get('byteOffset', 0)]) + jpeg
        body += b'\0' * (-len(body) % 4)
        self.picture['byteLength'], self.doc['buffers'][0]['byteLength'] = len(jpeg), len(body)
        self.doc['images'][0]['mimeType'] = 'image/jpeg'
        text = json.dumps(self.doc).encode()
        text += b' ' * (-len(text) % 4)
        with open(file, 'wb') as out:
            out.write(struct.pack('<4sII', b'glTF', 2, 28 + len(text) + len(body)))
            for kind, chunk in ((b'JSON', text), (b'BIN\0', body)): out.write(struct.pack('<I4s', len(chunk), kind) + chunk)


class View:
    """The map from one side: `shown` is its picture, `out` how many pixels each spot lies outside the outline, and which way that grows."""
    def __init__(self, middle, radius, way):
        ahead = -way
        right = unit(np.cross(ahead, [0, 0, 1] if abs(ahead[2]) < .9 else [0, 1, 0]))
        self.eye = middle + way * radius / np.sin(np.radians(ANGLE / 2))
        self.R = np.stack([right, np.cross(ahead, right), ahead])
        self.t = -self.R @ self.eye
        self.focal = SIDE / 2 / np.tan(np.radians(ANGLE / 2))

    def take(self, shown):
        self.shown = shown
        outline = cv2.distanceTransform((shown[:, :, 3] < .5).astype(np.uint8), cv2.DIST_L2, 5)
        out = cv2.GaussianBlur(cv2.resize(outline, None, fx=1 / COARSE, fy=1 / COARSE, interpolation=cv2.INTER_AREA), (0, 0), 1)
        out[out < .5] = 0
        self.out = np.dstack([out, cv2.Sobel(out, -1, 1, 0), cv2.Sobel(out, -1, 0, 1)])

    def project(self, points):
        x, y, z = (points @ self.R.T.astype(points.dtype) + self.t.astype(points.dtype)).T
        return x / z * self.focal + SIDE / 2, y / z * self.focal + SIDE / 2, z


def pick(picture, x, y, how=cv2.INTER_LINEAR):
    """The picture at many spots. OpenCV wants them in rows that are not too long."""
    rows = lambda v: np.pad(v - .5, (0, -len(v) % 4096)).reshape(-1, 4096).astype(np.float32)
    return cv2.remap(picture, rows(x), rows(y), how, borderMode=cv2.BORDER_REPLICATE).reshape(-1, *picture.shape[2:])[:len(x)]


def sticking(points, views):
    """How far each point sticks out of the outline, from the side where that is worst, and the way back."""
    far, back = np.zeros(len(points)), np.zeros_like(points)
    for view in views:
        x, y, z = view.project(points)
        out = pick(view.out, x / COARSE, y / COARSE)
        length = out[:, 0] * z / view.focal
        worse = np.nonzero(length > far)[0]
        far[worse] = length[worse]
        back[worse] = -(unit(out[worse, 1:]) @ view.R[:2]) * length[worse, None]
    return far, back


def edges_of(faces):
    edges = np.unique(np.sort(np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]]), 1), axis=0)
    return edges[edges[:, 0] != edges[:, 1]]


def trim(where, faces, views):
    """Pulls the points back to the outline. Returns where they end up and which faces stay."""
    edges = edges_of(faces)
    edge = np.median(np.linalg.norm(where[edges[:, 0]] - where[edges[:, 1]], axis=1))
    stay = (sticking(where, views)[0][faces] < SCRAP * edge).any(1)
    edges = edges_of(faces[stay])
    for _ in range(ROUNDS):
        far, back = sticking(where, views)
        where = where + back * .8
        moved = far > edge * .05
        for _ in range(2): moved[edges[moved[edges].any(1)].ravel()] = True
        beside, count = np.zeros_like(where), np.zeros(len(where))
        for a, b in (edges.T, edges.T[::-1]):
            np.add.at(beside, a, where[b])
            np.add.at(count, a, 1)
        moved &= count > 0
        where[moved] = where[moved] * .6 + .4 * beside[moved] / count[moved, None]
    stay &= (sticking(where, views)[0][faces] < edge * 2.5).all(1)
    _, piece = connected_components(coo_matrix((np.ones(2 * stay.sum()), (np.r_[faces[stay, 0], faces[stay, 1]], np.r_[faces[stay, 1], faces[stay, 2]])), shape=(len(where),) * 2), directed=False)
    size = np.bincount(piece[faces[stay, 0]])
    stay[stay] = size[piece[faces[stay, 0]]] > size.max() * .05
    return where, stay


def pixels(corners, faces, size):
    """For every pixel of the picture that lies on a face: the pixel, the face and the weights of its three corners."""
    a, b, c = (corners[faces[:, i]] * size for i in range(3))
    area = (b[:, 0] - a[:, 0]) * (c[:, 1] - a[:, 1]) - (c[:, 0] - a[:, 0]) * (b[:, 1] - a[:, 1])
    low = np.floor(np.minimum(np.minimum(a, b), c)).astype(int)
    span = (np.ceil(np.maximum(np.maximum(a, b), c)).astype(int) - low).max(1) + 1
    found = []
    for step in 2 ** np.arange(1, 13):  # faces of about the same size go together
        some = np.nonzero((span <= step) & (span > (step // 2 if step > 2 else 0)) & (np.abs(area) > 1e-9))[0]
        y, x = (v.ravel() for v in np.mgrid[:step, :step])
        for part in np.array_split(some, max(1, len(some) * step * step // 4_000_000)):
            if not len(part): continue
            px, py = low[part, :1] + x, low[part, 1:] + y
            dx, dy = px + .5 - a[part, :1], py + .5 - a[part, 1:]
            u = (dx * (c[part, 1:] - a[part, 1:]) - (c[part, :1] - a[part, :1]) * dy) / area[part, None]
            v = ((b[part, :1] - a[part, :1]) * dy - dx * (b[part, 1:] - a[part, 1:])) / area[part, None]
            inside = (u >= -1e-6) & (v >= -1e-6) & (u + v <= 1 + 1e-6) & (px >= 0) & (py >= 0) & (px < size) & (py < size)
            face = np.broadcast_to(part[:, None], u.shape)[inside]
            u, v = u[inside], v[inside]
            found.append((py[inside] * size + px[inside], face, np.stack([1 - u - v, u, v], 1).astype(np.float32)))
    return (np.concatenate(v) for v in zip(*found))


def paint(where, normal, views, radius):
    """The colour of each spot, mostly from the views that look straight at it, and whether any view shows it."""
    total, weights = np.zeros((len(where), 3), np.float32), np.zeros(len(where), np.float32)
    where, half = where.astype(np.float32), SIDE // 2
    for view in views:
        x, y, z = view.project(where)
        cell = (y / 2).astype(int).clip(0, half - 1) * half + (x / 2).astype(int).clip(0, half - 1)
        nearest = np.full(half * half, np.inf, np.float32)
        np.minimum.at(nearest, cell, z)
        facing = (unit(view.eye.astype(np.float32) - where) * normal).sum(1)
        seen = np.nonzero((facing > .15) & (z < nearest[cell] + radius * .012))[0]
        colour = pick(view.shown, x[seen], y[seen])
        solid = colour[:, 3] > .6
        seen, colour = seen[solid], colour[solid]
        weight = facing[seen] ** FACING * colour[:, 3]
        total[seen] += (weight / colour[:, 3])[:, None] * colour[:, :3]
        weights[seen] += weight
    return total / np.maximum(weights, 1e-12)[:, None], weights > 1e-6


def draw(file, views):
    from trainer.backend.compute.device import create_device
    from trainer.backend.render.pipeline import TrainingPipeline
    from trainer.config.config import AppearanceConfig
    from trainer.data.colmap import _projection_matrix
    from trainer.data.dataset import Camera
    points = files.read_ply(file, 45)
    pipeline = TrainingPipeline(device=create_device(), width=SIDE, height=SIDE, max_splats=len(points['means']), max_sort_pairs=PAIRS, appearance_config=AppearanceConfig(sh_degree=3), viewer_only=True, initial_state=points)
    pipeline.set_active_sh_degree(3)
    for view in views:
        pose = np.eye(4, dtype=np.float32)
        pose[:3, :3], pose[:3, 3] = view.R, view.t
        pipeline.render(Camera(view_matrix=pose, proj_matrix=_projection_matrix(fx=view.focal, fy=view.focal, cx=SIDE / 2, cy=SIDE / 2, width=SIDE, height=SIDE).astype(np.float32), image_size=(SIDE, SIDE)))
        view.take(np.ascontiguousarray(pipeline.read_output_image()).astype(np.float32))
    peak, dropped = pipeline.buffers.sort.stats.to_numpy().view(np.uint32)
    print(f'most splat-tile pairs {peak}, overflows {dropped}')


def main(file, ply, folder):
    model = Model(file)
    points, together = np.unique(model.points, axis=0, return_inverse=True)  # the picture on it splits points in two
    together, points = together.ravel(), points.astype(float)
    faces = together[model.faces]
    middle = (points.min(0) + points.max(0)) / 2
    radius = np.linalg.norm(points - middle, axis=1).max()

    ways = unit(np.array([-R.T @ t for R, t, _ in scene.read_model(folder)[1].values()]) - middle)
    chosen, apart = [0], np.full(len(ways), np.inf)
    while len(chosen) < min(VIEWS, len(ways)):  # each next one is the furthest from those there are
        apart = np.minimum(apart, 1 - ways @ ways[chosen[-1]])
        chosen.append(int(apart.argmax()))
    views = [View(middle, radius, way) for way in ways[chosen]]
    draw(ply, views)

    points, stay = trim(points, faces, views)
    faces, corners = faces[stay], model.faces[stay]
    across = np.cross(points[faces[:, 1]] - points[faces[:, 0]], points[faces[:, 2]] - points[faces[:, 0]])
    normals = np.zeros_like(points)
    for i in range(3): np.add.at(normals, faces[:, i], across)
    pixel, face, share = pixels(model.corners, corners, model.size)
    blend = lambda values: np.einsum('nk,nkd->nd', share, values.astype(np.float32)[faces[face]])
    colour, painted = paint(blend(points - middle) + middle, unit(blend(unit(normals))), views, radius)

    picture, bare = np.zeros((model.size ** 2, 3), np.uint8), np.ones(model.size ** 2, np.uint8)
    picture[pixel[painted]] = (colour[painted, ::-1] * 255).clip(0, 255)
    bare[pixel[painted]] = 0
    # What no view shows, and the gaps between the pieces of the picture, take the nearest colour.
    _, label = cv2.distanceTransformWithLabels(bare.reshape(model.size, -1), cv2.DIST_L2, 5, labelType=cv2.DIST_LABEL_PIXEL)
    known = np.nonzero(bare == 0)[0]
    source = np.zeros(label.max() + 1, np.int64)
    source[label.ravel()[known]] = known
    model.write(file, points[together], corners, picture[source[label.ravel()]].reshape(model.size, model.size, 3))
    print(f'{len(stay) - stay.sum()} of {len(stay)} faces cut off, {painted.mean():.1%} of the picture painted from {len(views)} views')


if __name__ == '__main__': main(*sys.argv[1:4])
