"""Trains splats while the photos are still arriving, on PERF-GS (BSD-3, Electronic Arts).

One JSON command per line comes in, one JSON event per line goes out.
  {"do": "update", "model": <COLMAP model folder>, "photos": <folder>, "masks": <folder or null>}   the cameras known so far
  {"do": "save", "name": "x"}   write the map as it is now and carry on
  {"do": "hold", "on": true}   leave the card to others until "on": false or the finish
  {"do": "finish", "setting": n}   no more photos will come: train as long as the app's "Training steps" setting asks for (see `rest_of`), then write the map
  {"do": "finish", "steps": n}   the same with exactly n more steps
Options are a JSON object as the first argument: out, held (an object in the hand, so masks also say what is empty), splats, spare, sh, size, exposure, every (seconds between previews),
start (a finished map to go on from: {"ply": <file>, "model": <the COLMAP model folder whose frame it is in>}).
"""
import json
import os
import queue
import random
import sys
import threading
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

for name in ('OPENBLAS_NUM_THREADS', 'OMP_NUM_THREADS'): os.environ[name] = '1'  # with more, NumPy crashes or hangs when several threads multiply large tables
here = Path(__file__).resolve().parent
sys.path[:0] = [str(here), str(here / 'perf' / 'src')]
events = os.fdopen(os.dup(1), 'w', encoding='utf-8', buffering=1)
os.dup2(2, 1)  # whatever libraries print belongs in the log
import cv2
import numpy as np
import slangpy as spy
import dense
import files
import scene
from trainer.backend.compute.device import create_device
from trainer.backend.densify.morton import morton_bounds
from trainer.backend.densify.structure_tensor import StructureTensor
from trainer.backend.memory.primitive_io import gaussian_records
from trainer.backend.render.pipeline import TrainingPipeline
from trainer.config.config import DensificationProperties, IterationContextualVariables, IterationEvents
from trainer.config.resolve import RunConfig, shader_specialization
from trainer.frontend.cli import parse_args
from trainer.frontend.densification import DensificationController
from trainer.frontend.factory import shader_defines
from trainer.frontend.queue_limiter import QueueLimiter
from trainer.frontend.schedule import ExtinctionHardnessSchedule, LearningRateSchedule

cv2.setNumThreads(1)
MOST_PHOTOS = 6000   # room for one exposure per photo
AHEAD = 10           # photos decoded in advance
TICKS = 10000        # resolution of the learning-rate schedule
REST = 30            # steps per photo after which training waits for news
SH_EVERY = 500       # while live, one more band of view-dependent colour after this many steps
CREDIT = .5          # what a step while photos still arrive is worth in the finish


def say(event, **more): print(json.dumps(dict(event=event, **more)), file=events, flush=True)


class Worker:
    def __init__(self, options):
        self.began = time.time()
        self.o = dict(held=False, splats=1_000_000, spare=1., sh=3, size=1600, exposure=1, every=5, anchors=28, mip=1, reset=1, grow=.62, share=3000, pace=1, cool=.35, extra=[], preview_sh=0, faint=26, trim=.029, start=None) | options
        self.args = parse_args(['--scene', '-', '--no-viewer', '--iters', '3000', '--preset', 'quality', '--sad-lambda-l2', '1', '--lambda-ssim', '0.5', '--sh-degree', str(self.o['sh']), *(('--mip-kernel-size', '0.3') if self.o['mip'] else ('--no-mip-splatting',)), *(('--ppisp',) if self.o['exposure'] else ()), *(('--w-alpha', '0.5') if self.o['held'] else ()), *self.o['extra']])
        self.threshold = self.args.grad_thresh
        self.device = create_device(defines=shader_defines(shader_specialization(self.args)))
        self.pipeline = None
        self.poses, self.known, self.order = {}, set(), {}
        self.visits, self.deck, self.loading = {}, [], deque()
        self.step = self.count = 0
        self.last = None               # steps to train after the final photo, once known
        self.began_last = 0
        self.frame = None              # similarity from the latest model's frame to the one trained in
        self.incoming, self.fresh = queue.Queue(), queue.Queue()
        self.loaders = ThreadPoolExecutor(5)
        self.writer = ThreadPoolExecutor(1)
        self.helper = ThreadPoolExecutor(1)
        self.writing = None
        self.seeding = 0
        self.news = 0                  # the step at which the cameras last changed
        self.previews = 0
        self.hold = False
        if self.o['start']:  # as if the photos of that map had been trained on live
            self.poses = scene.read_model(self.o['start']['model'])[1]
            self.known = set(self.poses)
            self.visits = {name: 5 for name in self.poses}
            self.step = self.news = 1500
        self.warm = self.step + 200   # by then the card's programs are built
        self.previewed = time.time()
        self.random = random.Random(0)
        
    # Runs beside the training: reading a model takes a second or so on a big scan.
    def read(self, command):
        cameras, poses, names, xyz, rgb, seen = scene.read_model(command['model'])
        frame = scene.align(self.poses, poses) if self.poses else None
        frame = frame or (1., np.eye(3), np.zeros(3))
        poses = {name: scene.move_pose(pose, frame) for name, pose in poses.items()}
        new = {name for name in poses if name not in self.known}
        first = not self.known
        self.known |= new
        some = next(iter(cameras.values()))
        shrink = min(1, self.o['size'] / max(some['width'], some['height']))
        size = (round(some['width'] * shrink), round(some['height'] * shrink)) if self.pipeline is None else (self.pipeline.width, self.pipeline.height)
        lenses = {i: scene.Lens(camera, *size) for i, camera in cameras.items()}
        xyz = frame[0] * xyz @ frame[1].T + frame[2]
        fresh = np.zeros(max(names) + 1)
        fresh[[i for i, name in names.items() if name in new]] = 1
        point, photo = seen
        wanted = np.bincount(point, fresh[photo], len(xyz)) >= .5 * np.bincount(point, minlength=len(xyz))  # mostly seen by new photos
        centers = np.array([-R.T @ t for R, t, _ in poses.values()])
        extent = float(np.linalg.norm(centers - centers.mean(0), axis=1).max() * 1.1)
        self.poses = poses
        folder = (Path(command['photos']), Path(command['masks']) if command.get('masks') else None)
        points = scene.seeds(xyz[wanted], rgb[wanted], scene.spacing(xyz[wanted], xyz)) if wanted.sum() > 3 else None
        self.fresh.put(dict(poses=poses, new=new, lenses=lenses, size=size, extent=extent, bounds=morton_bounds(xyz), points=points, frame=frame, folder=folder, first=first, model=command['model']))

    def take(self, u):
        self.news = self.step
        for name in sorted(u['poses']): self.order.setdefault(name, len(self.order))
        self.lenses, self.extent, self.bounds, self.folder, self.frame, self.now, self.model = u['lenses'], u['extent'], u['bounds'], u['folder'], u['frame'], u['poses'], u['model']
        self.names = sorted(self.now)
        self.config = RunConfig.from_args(self.args, self.extent)
        if self.pipeline is None: self.build(u)
        if self.pipeline.ppisp: self.pipeline.ppisp.use(len(self.order))
        self.rates = LearningRateSchedule(base=self.config.base_lrs, extent=self.extent, mean_steps=TICKS, iterations=TICKS, scale_rotation_decay=self.config.scale_rotation_lr_decay)
        self.densifier = DensificationController(pipeline=self.pipeline, args=self.args, densify_mode=self.config.densify_mode, densify_cfg=self.config.densify, structure_cfg=self.config.structure, extent=self.extent,
            image_width=u['size'][0], image_height=u['size'][1], morton_world_min=self.bounds[0], morton_world_max=self.bounds[1], extinction_hardness_schedule=ExtinctionHardnessSchedule(1, 0), queue_limiter=self.queue)
        some = self.names[::max(1, len(self.names) // 300)]  # enough to judge how fine each splat is seen
        self.pipeline.mip_filter.set_cameras([self.camera(name) for name in some])
        if not u['first']: self.add(u['points'])
        elif self.o['mip']: self.pipeline.mip_filter.compute()
        self.deck.clear()
        self.loading.clear()
        if self.o['anchors']:
            self.seeding += 1
            self.helper.submit(self.match, sorted(u['new']), dict(self.now), self.lenses, self.folder, self.extent, u['first'])

    def build(self, u):
        width, height = u['size']
        self.capacity = int(self.o['splats'] * self.o['spare'])
        c = self.config
        points = files.read_ply(self.o['start']['ply'], 3 * ((self.o['sh'] + 1) ** 2 - 1)) if self.o['start'] else u['points']
        most = self.capacity if self.o['start'] else self.capacity // 2
        if len(points['means']) > most:
            some = np.random.default_rng(0).choice(len(points['means']), most, replace=False)
            points = {k: v[some] for k, v in points.items()}
        self.pipeline = p = TrainingPipeline(device=self.device, width=width, height=height, max_splats=self.capacity, raster_config=c.raster, loss_config=c.loss, regularization_config=c.regularization,
            appearance_config=c.appearance, stbn_config=c.stbn, ppisp_views=range(MOST_PHOTOS) if c.ppisp else (), initial_state=points, densify_mode=c.densify_mode)
        self.structure = StructureTensor(self.device, width, height, commands=p.commands, kernels=p.kernels)
        self.queue = QueueLimiter(p.runtime)
        self.count = len(points['means'])

    def rest_of(self, setting):
        """The setting is meant for up to 300 photos, and more photos get as many looks each. Live steps count for something, a finished map
        for more, but the photos that came last still need at least half of the training."""
        whole = setting * max(1, len(self.now) / 300)
        return round(max(whole / 2, whole - CREDIT * self.step)) if not self.o['start'] else round(whole / 2)

    def camera(self, name):
        R, t, lens = self.now[name]
        return self.lenses[lens].camera(R, t)

    def files(self, name, folder):
        return folder[0] / name, folder[1] and folder[1] / f'{name}.png'

    # Runs beside the training too. Neighbouring photos are matched for points where the solver found none.
    def match(self, new, poses, lenses, folder, extent, first):
        try:
            names = sorted(poses)
            lens = np.array([poses[n][2] for n in names])
            R, t = np.array([poses[n][0] for n in names]), np.array([poses[n][1] for n in names])
            at = {n: i for i, n in enumerate(names)}
            most = self.o['anchors'] if first else 12
            anchors = [at[new[i]] for i in np.unique(np.linspace(0, len(new) - 1, min(most, len(new)), dtype=int))] if new else []
            plans = list(dense.pairs(R, t, lens, anchors, extent))
            width, height = lenses[lens[0]].size
            size = (672, max(96, round(672 * height / width)))
            needed = sorted({i for plan in plans for i in plan})
            small = lambda i: cv2.resize(lenses[lens[i]].load(*self.files(names[i], folder)), size, interpolation=cv2.INTER_AREA)
            with ThreadPoolExecutor(4) as pool:
                images = dict(zip(needed, pool.map(small, needed)))
                found = list(pool.map(lambda plan: dense.triangulate(R, t, lenses[lens[plan[0]]].projection, size, images, *plan, extent), plans))
            groups = [(names[plan[0]], *f) for plan, f in zip(plans, found) if f is not None and len(f[0])]
            self.fresh.put(dict(matches=groups, first=first))
        except Exception as error:
            print('matching failed:', repr(error), file=sys.stderr)
            self.fresh.put(dict(matches=[], first=first))

    def add_matches(self, u):
        self.seeding -= 1
        groups = u['matches']
        total = sum(len(g[1]) for g in groups)
        if not total: return
        share = min(1, min(256_000, self.capacity // 4) / total)
        pick = np.random.default_rng(self.step)
        out = []
        for name, xyz, rgb, radius in groups:
            if name not in self.now: continue
            some = pick.random(len(xyz)) < share
            xyz, rgb, radius = xyz[some], rgb[some], radius[some]
            if not u['first']:  # only where the map is still empty or wrong
                R, t, lens = self.now[name]
                self.pipeline.render(self.camera(name))
                image = self.pipeline.read_output_image()
                P, (w, h) = self.lenses[lens].projection, self.lenses[lens].size
                view = xyz @ R.T + t
                x = ((view[:, 0] / view[:, 2] * P[0, 0] + P[0, 2] + 1) * w / 2).astype(int).clip(0, w - 1)
                y = ((view[:, 1] / view[:, 2] * P[1, 1] + P[1, 2] + 1) * h / 2).astype(int).clip(0, h - 1)
                seen = image[y, x]
                bad = (seen[:, 3] < .8) | (np.abs(seen[:, :3] - rgb).mean(1) > .12)
                xyz, rgb, radius = xyz[bad], rgb[bad], radius[bad]
            out.append(scene.seeds(xyz, rgb, radius))
        self.add(scene.join(*out))

    def add(self, points):
        """Appends splats behind the living ones, with a clean optimiser state."""
        p, b = self.pipeline, self.pipeline.buffers
        n = p.primitives.count()
        points = points and {k: v[:max(0, self.capacity - n)] for k, v in points.items()}
        if points and len(points['means']):
            records = gaussian_records(p.primitives.dtype, **points)
            m, stride = len(records), records.dtype.itemsize
            encoder = self.device.create_command_encoder()
            encoder.upload_buffer_data(b.primitive.values.storage, n * stride, records.view(np.uint8))
            def clear(buffer, start, size):
                encoder.upload_buffer_data(buffer.storage, start, np.zeros(size, np.uint8))
            each = b.adam.state.storage.size // self.capacity
            clear(b.adam.state, n * each, m * each)
            if b.sh is not None:
                each = 4 * b.sh.feat_uints
                clear(b.sh.features_rest, n * each, m * each)
                for plane in range(b.sh.moment_planes): clear(b.sh.adam_rest, 4 * (plane * self.capacity + n), 4 * m)
            for buffer in (b.eta.n_total, *b.eta.components.values()): clear(buffer, 4 * n, 4 * m)
            self.device.submit_command_buffer(encoder.finish())
            p.primitives.set_count(n + m)
        p.densify_stats.clear()
        p.morton.reorder(*self.bounds, carry_eta=True)
        if self.o['mip']: p.mip_filter.compute()

    def next_photo(self):
        while len(self.loading) < AHEAD:
            if self.last is None and self.random.random() < .5: name = min(self.names, key=lambda n: (self.visits.get(n, 0), self.random.random()))
            else:
                if not self.deck:
                    self.deck = list(self.names)
                    self.random.shuffle(self.deck)
                name = self.deck.pop()
            self.visits[name] = self.visits.get(name, 0) + 1
            self.loading.append((name, self.loaders.submit(self.lenses[self.now[name][2]].load, *self.files(name, self.folder), self.o['faint'], self.o['trim'] if self.o['held'] else None)))
        name, image = self.loading.popleft()
        try: return name, image.result()
        except OSError:  # the owner just deleted it; the next update will leave it out too
            if name in self.names: self.names.remove(name)
            return self.next_photo()

    def progress(self):
        cool = self.o['cool']  # how far the learning rates cool down while photos still arrive
        if self.last is None: return min(cool, cool * self.step / 1500)
        begin = min(cool, cool * self.began_last / 1500)
        return begin + (1 - begin) * (self.step - self.began_last) / self.last

    def train(self):
        self.step += 1
        step, p = self.step, self.pipeline
        live, done = self.last is None, self.step - self.began_last
        progress = self.progress()
        growing = live or done <= self.o['grow'] * self.last
        limit = min(self.capacity, self.o['share'] * len(self.now)) if live and self.o['share'] else None
        whole = self.began_last == 0 and not live  # all photos were there from the start
        reset_at = round((self.began_last + .4 * self.last) / 100) * 100 if self.o['reset'] and not live and not self.o['start'] else 0
        pace = max(1, round(len(self.now) / 300)) if self.o['pace'] else 1  # with more photos a splat is seen less often, so it takes longer to judge it
        densify = growing and step > 100 * pace and step % (100 * pace) == 0 and step != reset_at
        structure = densify and step % (500 * pace) == 0
        prune = densify and step >= 900 * pace and step != reset_at + 100
        sh = min(self.o['sh'], int(progress * 2 * self.o['sh']) if whole else step // SH_EVERY)
        tick = min(TICKS, int(progress * TICKS) + 1)
        rates, p.loss.config = self.rates.short_objective(tick, self.rates.at(tick - 1), p.loss_config)
        name, image = self.next_photo()
        if self.o['held'] and p.ppisp: p.ppisp.share = max(.01, (image[::4, ::4, 3] == 255).mean())
        score = growing and step > 100 and step % self.args.sad_accum_every == 0
        p.targets.select(image)
        self.queue.before_submit()
        p.train_step(self.camera(name), lrs=rates, contextual=IterationContextualVariables(hardness_value=1., sh_degree=sh, ppisp_view_index=self.order[name] if self.config.ppisp else None,
            densification_variables=DensificationProperties(structure_tensor_texture=self.structure if score else None, track_blend_weight=growing and step > 800, track_screen_grad=growing,
                structure_kwargs={'per_view_grad_thresh': self.args.sad_freq_grad_threshold * p.width * p.height * 3 if score else None})))
        self.queue.record(p.last_submit_id)
        if densify:
            p.structure_densifier.limit = limit
            self.args.grad_thresh = 1e9 if limit and p.primitives.count() > limit else self.threshold
            self.densifier.run(step, IterationEvents(iteration=step, densify=True, opacity_reset=False, structure=structure, preview=False, render_all=False, log=False, eval=False, psnr_curve=False,
                morton=False, mip_after_densify=bool(self.o['mip']), mip_periodic=False, blend_prune=prune), 0)
        elif step == reset_at: p.opacity_reset.reset(self.config.densify)
        elif self.o['mip'] and not growing and step % 100 == 0 and done < self.last - 100: p.mip_filter.compute()

    def read_splats(self, sh=None):
        """Copies only the living splats off the card."""
        p, b = self.pipeline, self.pipeline.buffers
        n = p.primitives.count()
        def fetch(buffer, size):
            copy = self.device.create_buffer(size=size, usage=spy.BufferUsage.copy_source | spy.BufferUsage.copy_destination | spy.BufferUsage.shader_resource)
            encoder = self.device.create_command_encoder()
            encoder.copy_buffer(copy, 0, buffer.storage, 0, size)
            self.device.submit_command_buffer(encoder.finish())
            return copy.to_numpy()
        records = np.frombuffer(fetch(b.primitive.values, n * p.primitives.dtype.itemsize), p.primitives.dtype)
        smooth = np.frombuffer(fetch(b.primitive.filter_3d, 4 * n), np.float32) if self.o['mip'] else None
        packed = np.frombuffer(fetch(b.sh.features_rest, 4 * n * b.sh.feat_uints), np.uint32) if b.sh is not None and sh != 0 else None
        return records, smooth, packed

    def write(self, name, ply, sh=None):
        from trainer.common.sh import unpack_features_rest
        records, smooth, packed = self.read_splats(sh)
        frame, step, seconds, photos, model = self.frame, self.step, time.time() - self.began, len(self.now), self.model
        floats = self.pipeline.buffers.sh.rest_floats if packed is not None else 0
        if name == 'preview':
            self.previews += 1
            name, kind = f'preview_{self.previews}', 'preview'  # the last two stay on disk
        else: kind = 'done' if name == 'map' else 'saved'
        def work():
            rest = unpack_features_rest(packed, len(records), floats) if packed is not None else None
            data = files.bake(records['mean'], records['log_scale'], records['rot_quat'], records['opacity'], records['sh0'], rest, smooth, frame)
            if ply: files.write_ply(f"{self.o['out']}/{name}.ply", *data)
            files.write_spz(f"{self.o['out']}/{name}.spz", *data)
            if kind == 'preview': Path(f"{self.o['out']}/preview_{self.previews - 2}.spz").unlink(missing_ok=True)
            say(kind, file=name, step=step, splats=len(records), photos=photos, model=model, seconds=round(seconds, 2), written=round(time.time() - self.began, 2))
        self.previewed = time.time()
        self.writing = self.writer.submit(work)

    def listen(self):
        for line in sys.stdin:
            command = json.loads(line)
            try:
                if command['do'] == 'update': self.read(command)
                else: self.fresh.put(command)
            except Exception as error:
                say('problem', text=repr(error))
        self.fresh.put(dict(do='stop'))

    def run(self):
        threading.Thread(target=self.listen, daemon=True).start()
        say('ready', gpu=self.device.info.adapter_name, seconds=round(time.time() - self.began, 2))
        told, rate = time.time(), 0
        while True:
            rest = self.last is None and self.step - self.news >= max(2000, REST * len(self.poses))
            if rest and self.o['every']:  # the map as it will stay until there is news
                if self.writing: self.writing.result()
                self.write('preview', False, self.o['preview_sh'])
            while self.pipeline is None or not self.fresh.empty() or (self.seeding and self.step == 0 and self.last is not None) or rest or (self.hold and self.last is None):
                waited = time.time()
                u = self.fresh.get()
                told += time.time() - waited
                if u.get('do') == 'stop': return
                if u.get('do') == 'save':
                    if self.writing: self.writing.result()
                    self.write(u['name'], True)
                    continue
                if u.get('do') == 'hold':
                    self.hold = u['on']
                    continue
                if u.get('do') == 'finish': self.last, self.began_last = u.get('steps') or self.rest_of(u['setting']), self.step
                elif 'matches' in u: self.add_matches(u)
                else: self.take(u)
                rest = False
            if self.last is not None and self.step - self.began_last >= self.last: break
            self.train()
            if self.step == 1: say('training', photos=len(self.now), seconds=round(time.time() - self.began, 2))
            if self.step % 100 == 0:
                now, told = 100 / (time.time() - told), time.time()
                rate = .7 * rate + .3 * now if rate else now
                left = self.last and self.step > self.warm and round((self.last + self.began_last - self.step) / rate) or None
                if self.step <= self.warm: rate = 0  # the card's programs are still being built, which says nothing about the rest
                say('step', step=self.step, splats=self.pipeline.primitives.count(), of=self.last and self.last + self.began_last, rate=round(rate or now, 1), left=left, seconds=round(time.time() - self.began, 2))
            if self.o['every'] and time.time() - self.previewed > self.o['every'] and (self.writing is None or self.writing.done()): self.write('preview', False, self.o['preview_sh'])
        self.pipeline.runtime.wait_for_idle()
        if self.writing: self.writing.result()
        peak, dropped = self.pipeline.buffers.sort.stats.to_numpy().view(np.uint32)
        print(f'most splat-tile pairs {peak}, overflows {dropped}', file=sys.stderr)
        self.write('map', True)
        self.writing.result()


if __name__ == '__main__':
    options = json.loads(sys.argv[1])
    Path(options['out']).mkdir(parents=True, exist_ok=True)
    Worker(options).run()
    events.flush()
    os._exit(0)  # the listener still waits for input
