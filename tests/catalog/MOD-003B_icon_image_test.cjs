/* MOD-003B: exercise the actual image helper with no Supabase or network. */
'use strict';
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { createRequire } = require('node:module');

const root = resolve(__dirname, '../..');
const source = resolve(root, 'src/lib/catalog/icon-image.ts');
const localRequire = createRequire(source);
const ts = localRequire('typescript');
const sharp = localRequire('sharp');

// Compile the real TypeScript helper. Skip only Next's server-only runtime
// marker in this standalone Node test; no implementation is mocked.
const compiled = ts.transpileModule(readFileSync(source, 'utf8'), {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    esModuleInterop: true,
  },
  reportDiagnostics: true,
});
assert.equal((compiled.diagnostics || []).filter(d =>
  d.category === ts.DiagnosticCategory.Error).length, 0, 'TS transpilation error');
const mod = { exports: {} };
const testRequire = id => id === 'server-only' ? {} : localRequire(id);
new Function('require','module','exports',compiled.outputText)(testRequire,mod,mod.exports);
const {
  normalizeIconImage, readIconForm, IconInputError,
  ICON_MAX_FILE_BYTES, ICON_MAX_REQUEST_BYTES, ICON_PATH_PATTERN,
} = mod.exports;

function file(bytes, name, type) {
  return new File([bytes], name, { type });
}
async function rejectStatus(action, status, message) {
  await assert.rejects(action, err =>
    err instanceof IconInputError && err.status === status &&
    (!message || message.test(err.message)));
}
function request(form) {
  return new Request('http://localhost/api/admin/catalog/icons', {
    method:'POST', body:form,
  });
}
async function main() {
  // Use genuine transparent PNG and actual Sharp output inspection.
  const png = await sharp({
    create:{width:512,height:128,channels:4,background:{r:255,g:50,b:100,alpha:0}}
  }).png().toBuffer();
  const output = await normalizeIconImage(file(png,'cones.png','image/png'));
  const info = await sharp(output).metadata();
  assert.equal(info.format,'webp');
  assert.equal(info.width,256);
  assert.equal(info.height,64);
  assert.equal(info.hasAlpha,true);
  const raw = await sharp(output).ensureAlpha().raw().toBuffer();
  assert.equal(raw[3],0,'Transparency must be preserved');
  assert.ok(output.length <= ICON_MAX_FILE_BYTES);
  console.log('PASS: resize, WebP encoding and transparency');

  const small = await sharp({
    create:{width:32,height:24,channels:4,background:{r:200,g:100,b:50,alpha:1}}
  }).webp().toBuffer();
  const smallInfo = await sharp(await normalizeIconImage(file(small,'small.webp','image/webp'))).metadata();
  assert.equal(smallInfo.width,32);
  assert.equal(smallInfo.height,24);
  console.log('PASS: genuine WebP, no unnecessary enlargement');

  await rejectStatus(()=>normalizeIconImage(null),400);
  await rejectStatus(()=>normalizeIconImage('not a file'),400);
  await rejectStatus(()=>normalizeIconImage(file(Buffer.alloc(0),'empty.png','image/png')),400);
  await rejectStatus(()=>normalizeIconImage(file(Buffer.alloc(ICON_MAX_FILE_BYTES+1),'large.png','image/png')),413);
  await rejectStatus(()=>normalizeIconImage(file(Buffer.from('<svg/>'),'spoof.png','image/png')),415);
  await rejectStatus(()=>normalizeIconImage(file(png,'spoof.webp','image/webp')),415);
  const jpeg = await sharp(png).jpeg().toBuffer();
  await rejectStatus(()=>normalizeIconImage(file(jpeg,'spoof.png','image/png')),415);
  await rejectStatus(()=>normalizeIconImage(file(png.subarray(0,20),'broken.png','image/png')),400);
  const huge = await sharp({
    create:{width:4097,height:1,channels:3,background:'white'}
  }).png().toBuffer();
  await rejectStatus(()=>normalizeIconImage(file(huge,'oversized-dimensions.png','image/png')),400);
  console.log('PASS: missing, oversized, fake, wrong MIME, damaged and oversized-dimension files rejected');

  const form = new FormData();
  form.set('operation','create');
  form.set('name','Pink cones');
  form.set('photo',file(png,'cones.png','image/png'));
  const parsed = await readIconForm(request(form));
  assert.equal(parsed.get('operation'),'create');
  assert.equal(parsed.get('name'),'Pink cones');
  assert.equal((await parsed.get('photo').arrayBuffer()).byteLength,png.byteLength);
  await rejectStatus(()=>readIconForm(new Request('http://localhost',{
    method:'POST', body:'{}', headers:{'content-type':'application/json'}
  })),415);
  await rejectStatus(()=>readIconForm(new Request('http://localhost',{
    method:'POST', body:'x',
    headers:{'content-type':'multipart/form-data; boundary=x','content-length':String(ICON_MAX_REQUEST_BYTES+1)}
  })),413);
  // Test the actual streaming limit with a deliberately understated header.
  await rejectStatus(()=>readIconForm(new Request('http://localhost',{
    method:'POST', duplex:'half',
    headers:{'content-type':'multipart/form-data; boundary=x','content-length':'1'},
    body:new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(ICON_MAX_REQUEST_BYTES+1));
        controller.close();
      }
    })
  })),413);
  await rejectStatus(()=>readIconForm(new Request('http://localhost',{
    method:'POST',body:'not a multipart payload',
    headers:{'content-type':'multipart/form-data; boundary=x'}
  })),400);
  assert.equal(ICON_PATH_PATTERN.test('booking-icons/50000000-0000-4000-8000-000000000001.webp'),true);
  assert.equal(ICON_PATH_PATTERN.test('booking-icons/../arbitrary.svg'),false);
  console.log('PASS: multipart parsing, declared and actual request limits, storage key validation');
  console.log('NOTE: API authorization, database writes and Storage integration require separate tests.');
}
main().catch(err=>{console.error(err);process.exitCode=1;});
