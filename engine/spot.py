"""Says which photos show something that should be left out, so only those need a careful mask.

Runs YOLOX-s (Apache 2.0) on the graphics chip that uses the least power, so the fast one stays free for training.
Each line in is a JSON list of photo paths. Each line out is a JSON list with, for each photo, the things it saw.
"""
import json
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import cv2
import numpy as np
import onnxruntime as ort

SIDE = 640
SURE = .15  # low, because a photo masked for nothing costs little and a missed person leaves a smear
THINGS = dict(person=[0], vehicle=range(1, 9), animal=range(14, 24), screen=[62, 63, 67])  # numbers of the COCO classes


def load(file):
    try: image = cv2.imdecode(np.fromfile(file, np.uint8), cv2.IMREAD_COLOR)
    except (OSError, cv2.error): return None  # the owner just deleted it
    if image is None: return None  # damaged
    shrink = SIDE / max(image.shape[:2])
    image = cv2.resize(image, None, fx=shrink, fy=shrink, interpolation=cv2.INTER_AREA)
    square = np.full((SIDE, SIDE, 3), 114, np.float32)
    square[:image.shape[0], :image.shape[1]] = image
    return square.transpose(2, 0, 1)[None]


def look(photo):
    found = session.run(None, dict(images=photo))[0][0]
    best = (found[:, 4:5] * found[:, 5:]).max(0)
    return [thing for thing, numbers in THINGS.items() if best[list(numbers)].max() > SURE]


options = ort.SessionOptions()
options.enable_mem_pattern = False  # as DirectML asks for
options.log_severity_level = 3
# With the driver's own shortcuts, Intel chips answer nothing but zeros for this model.
intel = ('DmlExecutionProvider', dict(performance_preference='minimum_power', disable_metacommands='True'))
session = ort.InferenceSession(Path(__file__).parent / 'yolox_s.onnx', options, providers=[intel, 'CPUExecutionProvider'])

with ThreadPoolExecutor(3) as pool:
    for line in sys.stdin:
        files = json.loads(line)
        seen = []
        for i in range(0, len(files), 16):  # a few at a time, so a thousand photos don't fill the memory
            seen += [[] if photo is None else look(photo) for photo in pool.map(load, files[i:i + 16])]
        print(json.dumps(seen), flush=True)
