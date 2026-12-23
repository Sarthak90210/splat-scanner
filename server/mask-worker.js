// Runs the mask work off the main thread, so the window and uploads stay responsive.
import { workerData } from 'node:worker_threads'
import * as masks from './masks.js'

masks[workerData.task](workerData.input)
