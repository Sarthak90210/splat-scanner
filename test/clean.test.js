import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import test from 'node:test'

const engine = path.join(import.meta.dirname, '../engine')

// The thing is a ball of size 1, with smoke around it. A hand covers one end in 6 of 10 photos.
const CHECK = `
import sys, tempfile, os, gzip, struct, numpy as np, cv2
sys.path[:0] = [sys.argv[1]]
import clean, files
random = np.random.default_rng(1)
unit = lambda v: v / np.linalg.norm(v, axis=1, keepdims=True)
thing, smoke = unit(random.normal(size=(3000, 3))), unit(random.normal(size=(300, 3))) * 1.5
where = np.concatenate([thing, smoke]).astype(np.float32)
n = len(where)
opacity = np.where(np.arange(n) < len(thing), 2, -2).astype(np.float32)
rest = np.arange(n * 9, dtype=np.float32).reshape(n, 9) % 7 / 10
parts = where, np.full((n, 3), -4, np.float32), np.tile(np.float32([1, 0, 0, 0]), (n, 1)), opacity, random.random((n, 3)).astype(np.float32), rest
with tempfile.TemporaryDirectory() as folder:
    at = lambda name: os.path.join(folder, name)
    poses, lens = {}, dict(width=800, height=800, fx=700, fy=700, cx=400, cy=400)
    y, x = np.mgrid[:400, :400] + .5
    for i, z in enumerate(unit(random.normal(size=(100, 3)))):
        side = unit(np.cross(z, [[.3, .5, .8]]))[0]
        R = np.stack([side, np.cross(z, side), z])
        poses[f'{i}.jpg'] = R, np.array([0, 0, 4.]), 1
        mask = np.where(np.hypot(x - 200, y - 200) < 350 / np.sqrt(15) * 1.07, 255, 190).astype(np.uint8)
        end = R @ [1, 0, 0] + [0, 0, 4]
        if i % 10 < 6: mask[np.hypot(x - 200 - 350 * end[0] / end[2], y - 200 - 350 * end[1] / end[2]) < 40] = 0
        cv2.imwrite(at(f'{i}.jpg.png'), mask)
    clean.scene.read_model = lambda model: ({1: lens}, poses)
    files.write_ply(at('map.ply'), *parts)
    clean.clean(at('map.ply'), at('map.spz'), None, folder)
    left = files.read_ply(at('map.ply'), 9)
    size = np.linalg.norm(left['means'], axis=1)
    held = thing[:, 0] > .93
    assert (size < 1.1).sum() == len(thing), f'{(size < 1.1).sum()} of the thing is left, and of {held.sum()} in the hand {(left["means"][size < 1.1][:, 0] > .93).sum()}'
    assert (size > 1.1).sum() < 6, f'{(size > 1.1).sum()} smoke is left'
    assert np.allclose(left['features_rest'][:len(thing)], rest[:len(thing)]) and np.allclose(left['color_logits'][:len(thing)], parts[4][:len(thing)])
    files.write_spz(at('same.spz'), *(v[:len(thing)] for v in parts))
    one, two = (gzip.open(at(name)).read() for name in ('map.spz', 'same.spz'))
    assert struct.unpack_from('<I', one, 8)[0] == len(size)
    if len(size) == len(thing): assert one == two, 'the web file holds the same splats'
`

test('smoke beside a thing goes, and a part that a hand often covers stays', () => {
  execFileSync(path.join(engine, '../tools/python/python.exe'), ['-c', CHECK, engine], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  assert.ok(true)
})
