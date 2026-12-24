"""Tidies the open edges of a 3D model, such as the underside of a thing that stood on a table. There the surface runs out in spikes.

hem.py <model.glb> <step>   Cuts a strip off every wide opening and smooths the edge that is left. <step> is the fineness the surface was made with.
"""
import json
import struct
import sys
import numpy as np
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial import cKDTree

STRIP = 4      # steps to cut off
WIDE = 30      # steps across. Smaller holes stay as they are, because cutting there only makes them larger
SMOOTHING = 30 # rounds
KIND = {5123: '<u2', 5125: '<u4', 5126: '<f4'}  # how glTF numbers what it holds. Small models use the short one


def openings(faces, where, wide):
    """The edges with a face on one side only, of the openings that are wide enough."""
    edges, uses = np.unique(np.sort(np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]]), 1), axis=0, return_counts=True)
    edges = edges[uses == 1]
    _, group = connected_components(coo_matrix((np.ones(len(edges)), edges.T), shape=(len(where), len(where))), directed=False)
    low, high = np.full((len(where), 3), np.inf), np.full((len(where), 3), -np.inf)
    np.minimum.at(low, group[edges[:, 0]], where[edges[:, 0]])
    np.maximum.at(high, group[edges[:, 0]], where[edges[:, 0]])
    return edges[np.linalg.norm(high - low, axis=1)[group[edges[:, 0]]] > wide]


def hem(file, step):
    raw = open(file, 'rb').read()
    length = struct.unpack_from('<I', raw, 12)[0]
    doc, body = json.loads(raw[20:20 + length]), bytearray(raw[28 + length:])
    part = doc['meshes'][0]['primitives'][0]

    def read(index):
        accessor = doc['accessors'][index]
        start = doc['bufferViews'][accessor['bufferView']].get('byteOffset', 0) + accessor.get('byteOffset', 0)
        return accessor, start, np.frombuffer(bytes(body), KIND[accessor['componentType']], accessor['count'] * (3 if accessor['type'] == 'VEC3' else 1), start).reshape(-1, 3)

    spots, spots_at, points = read(part['attributes']['POSITION'])
    corners, corners_at, faces = read(part['indices'])
    where, same = np.unique(points, axis=0, return_inverse=True)  # the picture on it splits points in two
    same, where = same.ravel(), where.astype(float)
    edges = openings(same[faces], where, WIDE * step)
    if not len(edges): return print('no wide openings')
    away, _ = cKDTree(where[np.unique(edges)]).query(where)
    faces = faces[(away[same[faces]] > STRIP * step).any(1)]
    edges = openings(same[faces], where, WIDE * step)
    for _ in range(SMOOTHING):
        beside, count = np.zeros_like(where), np.zeros(len(where))
        for a, b in (edges.T, edges.T[::-1]):
            np.add.at(beside, a, where[b])
            np.add.at(count, a, 1)
        on = count > 0
        where[on] = (where[on] + beside[on] / count[on, None]) / 2
    print(f'{len(edges)} edges tidied, {corners["count"] // 3 - len(faces)} faces cut off')

    points = where[same].astype('<f4')
    body[spots_at:spots_at + points.nbytes] = points.tobytes()
    body[corners_at:corners_at + faces.nbytes] = faces.tobytes()
    spots.update(min=points.min(0).tolist(), max=points.max(0).tolist())
    corners['count'] = faces.size
    text = json.dumps(doc).encode()
    text += b' ' * (-len(text) % 4)
    with open(file, 'wb') as out:
        out.write(struct.pack('<4sII', b'glTF', 2, 28 + len(text) + len(body)))
        for kind, chunk in ((b'JSON', text), (b'BIN\0', body)): out.write(struct.pack('<I4s', len(chunk), kind) + chunk)


if __name__ == '__main__': hem(sys.argv[1], float(sys.argv[2]))
