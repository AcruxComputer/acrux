// Busy-loops N worker threads at normal priority for S seconds, to test the net under desktop load.
import { Worker, isMainThread, workerData } from 'node:worker_threads';
if (isMainThread) {
  const [n, s] = process.argv.slice(2).map(Number);
  for (let i = 0; i < n; i++) new Worker(new URL(import.meta.url), { workerData: Date.now() + s * 1000 });
} else {
  let x = 0;
  while (Date.now() < workerData) for (let i = 0; i < 1e6; i++) x += Math.sqrt(i);
}
