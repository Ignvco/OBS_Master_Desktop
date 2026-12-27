import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

test('Offline typography ships all declared faces with local URLs and original notices',()=>{
  const css=readFileSync('src/fonts.css','utf8');
  const licenses=readFileSync('public/fonts/LICENSES.txt','utf8');
  const files=new Set<string>();
  const families=new Set<string>();
  for(const block of css.split('@font-face').slice(1)){
    const family=block.match(/font-family: '([^']+)'/)![1];
    const file=block.match(/url\('\x2ffonts\x2f([a-z0-9-]+\.woff2)'\)/)![1];
    assert.equal(readFileSync(join('public/fonts',file)).subarray(0,4).toString(),'wOF2');
    assert.ok(licenses.includes(family+' · @fontsource'));
    files.add(file);families.add(family);
  }
  assert.equal(files.size,13);
  assert.equal(families.size,5);
  assert.equal(licenses.match(/SIL OPEN FONT LICENSE Version 1.1/gi)?.length,5);
  assert.doesNotMatch(css,/https?:|local\(/);
});
