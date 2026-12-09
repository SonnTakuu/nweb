import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../../src/db.mjs';
import { createRelations } from '../../src/store/people-graph.mjs';

const early = '2010-01-01', late = '2020-01-01';
// A 是查看者（T-369 起账户节点之间的线只有管理员或当事人能改，所以 A 取管理员）。每行用实际迁移库、实际写入和实际查询；期望只写其他账户。
const cases = [
  ['三代：A→B→C', [['parent','A','B'],['parent','B','C']], {B:null,C:null}],
  ['孩子反向找父母和祖父母：C→B→A', [['parent','C','B'],['parent','B','A']], {B:null,C:null}],
  ['同胞：B→A、B→C', [['parent','B','A'],['parent','B','C']], {B:null,C:null}],
  ['伴侣无日期：A–B；B→C', [['partner','A','B'],['parent','B','C']], {}],
  ['再婚：A–B（已结束）、A–C 日期不同；C→D', [['partner','A','B',early,true],['partner','A','C',late],['parent','C','D']], {B:early,C:late,D:late}],
  ['两段伴侣取最晚：A–B（晚）–C（早）', [['partner','A','B',late],['partner','B','C',early]], {B:late,C:late}],
  ['多路径取最早：A–B（晚）；A–C（早），B→C', [['partner','A','B',late],['partner','A','C',early],['parent','B','C']], {B:early,C:early}],
  ['只有朋友：A··B（早），A··C（空），B··D，B→E', [['friend','A','B',early],['friend','A','C'],['friend','B','D',late],['parent','B','E']], {B:early}],
  ['断开的子图：A→B；C–D', [['parent','A','B'],['partner','C','D',early]], {B:null}],
  ['共同孩子不绕过伴侣线：A→C、B→C、A–B（晚）', [['parent','A','C'],['parent','B','C'],['partner','A','B',late]], {B:late,C:null}],
  ['共同孩子不帮空日期伴侣进图：A→C、B→C、A–B（空）', [['parent','A','C'],['parent','B','C'],['partner','A','B']], {C:null}],
  ['祖辈跳数上限：F→E→D→C→B→A', [['parent','F','E'],['parent','E','D'],['parent','D','C'],['parent','C','B'],['parent','B','A']], {B:null,C:null,D:null,E:null}],
  ['手工节点作中转：A–X（早）→B', [['partner','A','X',early],['parent','X','B']], {B:early}],
  ['停用的 B 和软删的 D 不作桥：A–B→C；A→D→E', [['partner','A','B',early],['parent','B','C'],['parent','A','D'],['parent','D','E']], {}, {disabled:'B',deleted:'D'}],
  ['较早路径耗尽跳数不覆盖较短路径：A–B（晚）；A→C→D→E→B；B→F', [['partner','A','B',late],['parent','A','C'],['parent','C','D'],['parent','D','E'],['parent','E','B'],['parent','B','F']], {B:null,C:null,D:null,E:null,F:late}],
  ['起点停用', [['parent','A','B']], {}, {disabled:'A'}],
  ['起点还没成为节点', [], {}, {unplaced:'A'}],
];
for (const [name,edges,expected,opts={}] of cases) test(name, () => {
  const db = new DatabaseSync(':memory:');
  try {
    migrate(db);
    const graph = createRelations(db), nodes = {}, users = {};
    for (const n of ['A','B','C','D','E','F','X']) {
      if (n !== 'X') users[n] = Number(db.prepare("INSERT INTO user (username,role,password_hash) VALUES (?,?,'')").run(n,n === 'A' ? 'ADMIN' : 'USER').lastInsertRowid);
      if (n !== opts.unplaced) nodes[n] = graph.saveNode(users.A,{name:n,userId:users[n],birthDate:n === 'A' || n === 'X' ? '1990-01-01' : undefined}).node.id;
    }
    for (const [kind,a,b,date,ended] of edges) graph.saveEdge(users.A,{kind,fromId:nodes[a],toId:nodes[b],date,ended});
    if (opts.deleted) graph.deleteNode(users.A,nodes[opts.deleted]);
    if (opts.disabled) db.prepare("UPDATE user SET row_status='ARCHIVED' WHERE id=?").run(users[opts.disabled]);
    assert.deepEqual(graph.memoryMembers(users.A),Object.entries(expected).sort().map(([n,fromDate]) => ({userId:users[n],nodeId:nodes[n],fromDate})));
  } finally { db.close(); }
});
