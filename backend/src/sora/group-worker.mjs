// 夜间的大图库排序和择图不占用 HTTP 服务的事件循环。仅传递本机元数据。
import { parentPort, workerData } from 'node:worker_threads';
import { groupAssets } from './groups.mjs';

const photos = [];
parentPort.on('message', batch => {
  if (batch) {
    for (const photo of batch) photos.push(photo);
    return;
  }
  const { groups, inferredHomes } = groupAssets(photos, workerData);
  parentPort.postMessage({ groups, inferredHomes });
  parentPort.close();
});
