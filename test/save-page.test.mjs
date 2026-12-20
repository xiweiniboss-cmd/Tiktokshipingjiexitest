import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { page, response, limit, flush } from './helpers/save-fixture.mjs';

const html = readFileSync('index.html','utf8');
function section(from, to) {
  const start = html.indexOf(from), end = html.indexOf(to,start);
  assert.ok(start >= 0 && end > start);
  return html.slice(start,end);
}
const source = 'https://media.test/one';
function setup(...responses) {
  const p = page(...responses);
  const c = p.context;
  Object.assign(c, {$:p.get, dlHint:p.get('dlHint'), parseBtn:p.get('parseBtn'),
    setParseBtn(){},resetParseBtn(){},hideError(){},showError(err){ p.error = err; }});
  runInNewContext(section('  function dlProxy(', '  function setParseBtn('), c);
  p.download = () => c.downloadFile(source,'v.mp4');
  return p;
}

test('page keeps a reusable save button through cancellation and close, discard clears it',async () => {
  const p = setup(response());
  p.download();
  await flush();
  await p.click('share');
  p.click('close');
  assert.equal(p.get('saveBtn').style.display,'block');
  p.context.window.__saveFile();
  await p.click('share');
  assert.equal(p.shared.length,2);
  assert.equal(p.shared[0],p.shared[1]);
  assert.equal(p.requests.length,1);
  p.click('discard');
  assert.equal(p.context._pendingFile,null);
  assert.equal(p.get('saveBtn').style.display,'none');
});

test('pagehide releases pending video and ignores late sharing callbacks',async () => {
  const p = setup(response());
  p.download();
  await flush();
  let reject;
  p.context.navigator.share = () => new Promise((_,no)=>{reject=no;});
  const share = p.click('share');
  p.hide();
  reject(new DOMException('cancel','AbortError'));
  await share;
  p.context.window.__saveFile();
  assert.equal(p.context._pendingFile,null);
  assert.equal(p.boxes.length,1);
});

for (const length of [null,limit,limit+1]) test('small size estimate, actual length '+length,async () => {
  const large = response(length,[limit,1]);
  const p = setup(large);
  p.download();
  await flush();
  assert.equal(p.context._pendingFile,null);
  assert.equal(p.boxes.length,0);
  assert.equal(p.links.length,1);
  const url = new URL(p.links[0],'https://site.test');
  assert.equal(url.origin,'https://site.test');
  assert.equal(url.pathname,'/api/dl');
  assert.equal(url.searchParams.get('url'),source);
  assert.equal(large.state.reads,length > limit ? 0 : 2);
  assert.equal(large.state.cancels,1);
  assert.equal(large.state.releases,length > limit ? 0 : 1);
  p.tick(2000);
  assert.equal(p.timers.size,0);
});

test('100 MiB exactly with or without length is accepted', async () => {
  for (const n of [limit,null]) {
    const media = response(n,[limit-1,1]);
    const p = setup(media);
    p.download();
    await flush();
    assert.equal(p.context._pendingFile?.size,limit);
    assert.equal(media.state.releases,1);
    assert.equal(p.timers.size,0);
  }
});

test('truncation, interruption and timeout leave no complete file or live reader',async () => {
  for (const bad of [response(4096,[2048]),response(2048,[2048,'error']),response(null,[2048,'hang'])]) {
    const p = setup(bad);
    p.download();
    await flush();
    p.tick(45000);
    await flush();
    p.tick(3000);
    assert.equal(p.boxes.length,0);
    assert.ok(p.error);
    assert.doesNotMatch(p.get('dlProgTxt').textContent,/100%|完成/);
    assert.equal(bad.state.releases,1);
    assert.equal(p.timers.size,0);
  }
});

test('new task cancels an in-flight read and a late callback cannot replace it',async () => {
  const bad = response(null,[4096,'hang']);
  const p = setup(bad,response());
  p.download();
  await flush();
  p.download();
  await flush();
  assert.equal(bad.state.cancels,1);
  assert.equal(bad.state.releases,1);
  assert.equal(p.context._pendingFile?.size,2048);
  assert.equal(p.boxes.length,1);
  assert.equal(p.timers.size,0);
});

test('rendering a new result invalidates the previous save action',async () => {
  const p = setup(response());
  const c = p.context;
  Object.assign(c,{resultBox:p.get('result'),result:p.get('result'),mediaBox:p.get('media'),
    resList:p.get('resList'), dlBtn:p.get('dlBtn'), clearPrevTimer(){}, fileName:()=> 'new.mp4'});
  c.dlHint.getAttribute = () => '';
  p.download();
  await flush();
  await p.click('share');
  p.click('close');
  runInNewContext(section('  function renderResult(d){','\n  }') + '\n  }',c);
  c.renderResult({play:'https://media.test/new',_verifiedSize:1234});
  c.window.__saveFile();
  await flush();
  assert.equal(p.boxes.length,1);
  assert.equal(p.shared.length,1);
  assert.equal(c._pendingFile,null);
});

test('a small range probe cannot authorize a larger actual response',async()=>{
  const probe = response(1,[],206);
  probe.headers.set('content-range','bytes 0-0/2048');
  const p = setup(probe,response(null,[limit,1]));
  p.context.smartDownload(source,'v.mp4');
  await flush();
  assert.equal(p.requests[0].opts.headers.Range,'bytes=0-0');
  assert.equal(p.requests[1].url,source);
  assert.equal(p.links[0],p.requests[0].url);
  assert.equal(p.boxes.length,0);
});

test('same video with a probed backup reopens, switching quality drops its retry',async()=>{
  const p = setup(response(0,[],403),response(null,[]),response(),response(2048),response());
  const trigger = p.get('dlBtn');
  const open = () => p.context.smartDownload(source,'v.mp4',['https://media.test/b'],trigger);
  open();
  await flush();
  assert.match(p.requests[2].url,/media.test%2Fb/);
  p.click('close');
  open();
  await flush();
  assert.equal(p.requests.length,3);
  p.click('close');
  p.context.smartDownload('https://media.test/hd','hd.mp4',null,p.get('hd'));
  assert.ok(trigger.next.removed);
  await flush();
  assert.equal(p.context._pendingFile.name,'hd.mp4');
});

test('the original download action reopens the completed file, discard removes the reuse key',async()=>{
  const p=setup(response(),response());
  p.download();
  await flush();
  await p.click('share');
  p.click('close');
  p.download();
  await flush();
  await p.click('share');
  assert.equal(p.requests.length,1);
  assert.equal(p.shared[0],p.shared[1]);
  p.click('discard');
  p.download();
  await flush();
  assert.equal(p.requests.length,2);
  assert.equal(p.timers.size,0);
});
