import assert from 'node:assert/strict';
import test from 'node:test';
import { assignSegmentsToDeliverables } from '../../tender/deliverable-template';
import {
  buildMasterFromBlocks,
  buildSkeletonDocx,
  readBmSecCounts,
  readbackMaster,
  replaceDocumentBody,
  splitFormatBlocks,
  splitFormatParagraphs,
  topLevelBlocks,
} from '../../tender/template-docx';
import JSZip from 'jszip';

test('格式合集按分册标题切开，没有格式标题时不产生切片', () => {
  const chunks = splitFormatParagraphs([
    '第一章 投标人须知',
    '投标文件格式',
    '第一部分 商务部分',
    '投标函',
    '第二部分 技术部分',
    '技术方案',
  ]);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0]?.volumeTitle, '第一部分 商务部分');
  assert.deepEqual(chunks[1]?.lines, ['第二部分 技术部分', '技术方案']);
  assert.deepEqual(splitFormatParagraphs(['第一章 投标人须知']), []);
});

test('对不上的切片不归进第一册', () => {
  const { assigned, unmatched } = assignSegmentsToDeliverables(
    [{ id: 'seg_unknown', volumeTitle: '其他说明' }],
    [
      { deliverableId: 'deliv_a', packageCode: 'PKG-1', title: '商务文件', volumeType: 'commercial' },
      { deliverableId: 'deliv_b', packageCode: 'PKG-1', title: '技术方案', volumeType: 'technical' },
    ],
  );
  assert.equal(assigned.get('deliv_a')?.length, 0);
  assert.equal(unmatched.length, 1);
});

test('分节符后的投标文件格式整段保留，不要求再写商务或技术分册', () => {
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:r><w:t>第五部分 投标文件格式12</w:t></w:r></w:p>
<w:p><w:pPr><w:sectPr><w:pgSz w:w="1" w:h="1"/></w:sectPr></w:pPr><w:r><w:t>目录结束</w:t></w:r></w:p>
<w:p><w:r><w:t>（二）投标文件格式参照第五部分“投标文件格式”。</w:t></w:r></w:p>
<w:p><w:r><w:t>第五部分 投标文件格式</w:t></w:r></w:p>
<w:p><w:r><w:t>投标书</w:t></w:r></w:p>
<w:tbl><w:tr><w:tc><w:p><w:r><w:t>开标一览表</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>
</w:body></w:document>`;
  const chunks = splitFormatBlocks(topLevelBlocks(document));
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]?.volumeTitle, '第五部分 投标文件格式');
  assert.equal(chunks[0]?.blocks.some((block) => block.text.includes('投标书')), true);
  assert.equal(chunks[0]?.blocks.some((block) => block.kind === 'tbl'), true);
  assert.equal(chunks[0]?.blocks.some((block) => block.text.includes('目录结束')), false);
});

test('切片保留原表格和段落格式', async () => {
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:r><w:t>投标文件格式</w:t></w:r></w:p>
<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>商务部分格式</w:t></w:r></w:p>
<w:tbl><w:tr><w:tc><w:p><w:r><w:t>序号</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>页码</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>
</w:body></w:document>`;
  const source = new JSZip();
  source.file('[Content_Types].xml', '<Types/>');
  source.file('word/styles.xml', '<w:styles><w:style w:styleId="a"><w:name w:val="heading"/></w:style></w:styles>');
  source.file('word/document.xml', document);
  const bytes = await source.generateAsync({ type: 'nodebuffer' });
  const blocks = topLevelBlocks(document);
  const chunks = splitFormatBlocks(blocks);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]?.blocks.some((block) => block.kind === 'tbl'), true);
  const rebuilt = await replaceDocumentBody(bytes, chunks[0]?.blocks.map((block) => block.xml) ?? []);
  const xml = await JSZip.loadAsync(rebuilt).then((zip) => zip.file('word/document.xml')?.async('string') ?? '');
  const styles = await JSZip.loadAsync(rebuilt).then((zip) => zip.file('word/styles.xml')?.async('string') ?? '');
  assert.match(xml, /<w:tbl>/);
  assert.match(xml, /<w:b\/>/);
  assert.match(xml, /<w:pgSz /);
  assert.match(styles, /heading/);
});

test('格式自拟章节不把目录标题补成无样式正文', async () => {
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:r><w:t>技术方案</w:t></w:r></w:p>
<w:p><w:r><w:t>投标人应根据技术要求提供相应方案，格式自拟。</w:t></w:r></w:p>
<w:p><w:r><w:t>技术评审相关附件</w:t></w:r></w:p>
<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>
</w:body></w:document>`;
  const source = new JSZip();
  source.file('word/document.xml', document);
  const bytes = await source.generateAsync({ type: 'nodebuffer' });
  const built = await buildMasterFromBlocks(bytes, topLevelBlocks(document), [
    { sectionId: 'tnd:plan', title: '技术方案与功能实现' },
    { sectionId: 'tnd:schedule', title: '项目实施与进度计划' },
  ]);
  const xml = await JSZip.loadAsync(built.docx).then((zip) => zip.file('word/document.xml')?.async('string') ?? '');
  assert.equal(xml.includes('技术方案与功能实现'), false);
  assert.equal(xml.includes('项目实施与进度计划'), false);
  assert.equal(built.tailSectionIds.length, 0);
  const draftAt = xml.indexOf('格式自拟');
  const bookmarkAt = xml.indexOf('BM_SEC_');
  const annexAt = xml.indexOf('技术评审相关附件');
  assert.equal(draftAt >= 0 && bookmarkAt > draftAt && annexAt > bookmarkAt, true);
});

test('骨架母版为每个叶子章节写入唯一的 BM_SEC 书签', async () => {
  const built = await buildSkeletonDocx([
    { sectionId: 'tnd_1:tech', title: '技术方案' },
    { sectionId: 'tnd_1:power', title: '冗余电源' },
  ]);
  const counts = await readBmSecCounts(built.docx);
  const readback = readbackMaster(counts, built.sectionBlockMap, ['tnd_1:tech', 'tnd_1:power']);
  assert.equal(readback.ok, true);
  assert.equal(built.tailSectionIds.length, 0);
  assert.equal([...counts.values()].every((count) => count === 1), true);
});
