// Built-in workflow; tickets take independent copies when created.
const definitions = [
  ['ask','提出需求','owner',null,false,'plan'],
  ['intake','收单与复述','pm','message:intake',false,'plan'],
  ['research','调查','pm','card:plan',false,'plan'],
  ['plan','方案确认','owner','reply:plan',false,'plan'],
  ['proto','原型设计','pm','card:proto',false,'proto'],
  ['trial','原型验收','owner','reply:proto',false,'proto'],
  ['split','拆分与派工','pm','message:start',false,'build'],
  ['build','制作','dev','internal',true,'build'],
  ['review','独立评审','review','internal',true,'build'],
  ['merge','合并','pm','internal',true,'build'],
  ['toProto','放上 Proto','pm','message:ready',false,'build'],
  ['toCanary','放上 Canary','pm','card:canary',false,'canary'],
  ['canary','Canary 验收','owner','reply:canary',false,'canary'],
  ['integ','整合测试','pm','message:integ',false,'canary'],
  ['toDev','放上 Dev','pm,ops','card:dev',false,'dev'],
  ['release','衍生为正式服务','pm,ops','card:release',false,'dev'],
  ['close','用上、结单','owner','reply:close',false,'use'],
];
const steps = definitions.map(([key,name,owners,artifact,internal,segment]) => ({ key, name, owners: owners.split(','), artifact, internal, segment }));
const full = steps.map(s => s.key);
export const workflowV1 = Object.freeze({
  version: 1, steps,
  flows: { full, decide: full.filter(k => !['proto','trial'].includes(k)), infra: ['ask','intake','research','plan','build','review','merge','toDev','close'], release: ['toCanary','canary','integ','toDev','release','close'], rule: ['ask','intake','build','review','close'] },
  types: [['feature','新功能','full'],['change','修改','full'],['bug','缺陷','full'],['correct','纠正','full'],['decide','拿主意','decide'],['release','放出','release'],['rule','制度','rule']].map(([key,name,flow]) => ({key,name,flow})),
  cardKinds: [
    ['plan','方案 卡','decide','pass','plan','research','research'],
    ['proto','原型设计方案 卡','trial','pass','trial','proto','proto'],
    ['canary','Canary 验收 卡','trial','pass','canary','toCanary','build'],
    ['dev','Dev 放出 卡','release','approve',null,null,null],
    ['release','正式发布 卡','release','approve',null,null,null],
    ['close','结单 卡','release','close','close',null,'build'],
    ['unblock','解除阻塞 卡','unblock','done',null,null,null],
  ].map(([key,name,group,mode,opensStep,producerStep,fixBackTo]) => ({key,name,group,mode,opensStep,producerStep,fixBackTo})),
  messageKinds: [['intake','收单 消息','intake'],['start','开工 消息','split'],['ready','成品 消息','toProto'],['integ','整合测试 消息','integ'],['info','消息',null]].map(([key,name,completes]) => ({key,name,completes})),
  segments: ['plan','proto','build','canary','dev','use'],
});

export function makeSteps(flow) {
  const keys = workflowV1.flows[flow];
  if (!keys) throw new RangeError('unknown flow');
  return keys.map((key, i) => {
    const def = workflowV1.steps.find(s => s.key === key);
    const state = keys[0] === 'ask' ? (i === 0 ? 'done' : i === 1 ? 'cur' : 'todo') : (i === 0 ? 'cur' : 'todo');
    return { key, name: def.name, owners: [...def.owners], state, doneAt: null, doneBy: null, artifact: null, summary: null };
  });
}
export function nextStep(steps, key) {
  const i = steps.findIndex(s => s.key === key);
  return i < 0 ? null : steps.slice(i + 1).find(s => s.state !== 'skipped') ?? null;
}
