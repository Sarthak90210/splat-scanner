import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import test from 'node:test'

const engine = path.join(import.meta.dirname, '../engine')

// The map is a ball of size 1, red in front and blue behind. The model of it is lumpy and fat, and has a scrap floating beside it.
const CHECK = `
import sys, numpy as np
sys.path[:0] = [sys.argv[1]]
import paint
paint.SIDE = 800
rows, cols = 60, 120
down, round_ = np.meshgrid(np.linspace(.02, np.pi - .02, rows), np.linspace(0, 2 * np.pi, cols, endpoint=False), indexing='ij')
way = np.stack([np.sin(down) * np.cos(round_), np.sin(down) * np.sin(round_), np.cos(down)], -1).reshape(-1, 3)
fat = way * (1.05 + .03 * np.sin(9 * round_.ravel()))[:, None]
a = np.array([[i * cols + j, i * cols + (j + 1) % cols, (i + 1) * cols + j, (i + 1) * cols + (j + 1) % cols] for i in range(rows - 1) for j in range(cols)])
ball = np.concatenate([a[:, [0, 2, 1]], a[:, [1, 2, 3]]])
points, faces = np.concatenate([fat, [[1.6, 0, 0], [1.65, 0, 0], [1.6, .05, 0]]]), np.concatenate([ball, [[len(fat), len(fat) + 1, len(fat) + 2]]])
views = [paint.View(np.zeros(3), 1.7, w) for w in paint.unit(np.random.default_rng(1).normal(size=(40, 3)))]
y, x = np.mgrid[:paint.SIDE, :paint.SIDE] + .5
for view in views:
    ray = paint.unit(np.stack([(x - paint.SIDE / 2) / view.focal, (y - paint.SIDE / 2) / view.focal, np.ones_like(x)], -1)) @ view.R
    middle = -ray @ view.eye
    under = 1 - (view.eye @ view.eye - middle ** 2)
    hit = view.eye + ray * (middle - np.sqrt(np.maximum(under, 0)))[..., None]
    view.take((np.dstack([hit[..., 0] > 0, np.zeros_like(x), hit[..., 0] <= 0, np.ones_like(x)]) * (under > 0)[..., None]).astype(np.float32))
points, stay = paint.trim(points, faces, views)
size = np.linalg.norm(points[:len(fat)], axis=1)
assert not stay[-1] and stay[:-1].all(), 'the scrap goes and the ball stays'
assert .97 < size.min() and size.max() < 1.02, (size.min(), size.max())
colour, painted = paint.paint(points[:len(fat)], paint.unit(points[:len(fat)]), views, 1.7)
clear = painted & (np.abs(points[:len(fat), 0]) > .1)
assert painted.mean() > .98 and np.abs(colour[clear, 0] - (points[:len(fat)][clear, 0] > 0)).max() < .05, (painted.mean(), np.abs(colour[clear, 0] - (points[:len(fat)][clear, 0] > 0)).max())
pixel, face, share = (list(v) for v in paint.pixels(np.array([[.1, .1], [.9, .1], [.1, .9]]), np.array([[0, 1, 2]]), 64))
assert len(set(pixel)) == len(pixel) and abs(len(pixel) - .32 * 64 * 64) < 80, len(pixel)
`

test('a fat 3D model is pulled back to the outline of the map, loses its scraps and takes the colours of the map', () => {
  execFileSync(path.join(engine, '../tools/python/python.exe'), ['-c', CHECK, engine], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  assert.ok(true)
})
