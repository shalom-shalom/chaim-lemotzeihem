// בניית קובץ Word (docx) מימין לשמאל, בלי ספריות חיצוניות.
// קובץ docx הוא ZIP של כמה קבצי XML; כאן נבנה ZIP פשוט (בלי דחיסה).
(function (root) {
  'use strict';

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  function zip(files) {
    const enc = new TextEncoder();
    const chunks = [];
    const central = [];
    let offset = 0;
    const u16 = (v) => [v & 0xff, (v >>> 8) & 0xff];
    const u32 = (v) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
    files.forEach(({ name, data }) => {
      const nameBytes = enc.encode(name);
      const body = typeof data === 'string' ? enc.encode(data) : data;
      const crc = crc32(body);
      // UTF-8 names flag (bit 11); date 1980-01-01 because a zero date is rejected by strict readers
      const local = [0x50, 0x4b, 0x03, 0x04, ...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0x21),
        ...u32(crc), ...u32(body.length), ...u32(body.length), ...u16(nameBytes.length), ...u16(0)];
      chunks.push(new Uint8Array(local), nameBytes, body);
      central.push({ nameBytes, crc, size: body.length, offset });
      offset += local.length + nameBytes.length + body.length;
    });
    const cdStart = offset;
    central.forEach((f) => {
      const rec = [0x50, 0x4b, 0x01, 0x02, ...u16(20), ...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0x21),
        ...u32(f.crc), ...u32(f.size), ...u32(f.size), ...u16(f.nameBytes.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0),
        ...u32(0), ...u32(f.offset)];
      chunks.push(new Uint8Array(rec), f.nameBytes);
      offset += rec.length + f.nameBytes.length;
    });
    const end = [0x50, 0x4b, 0x05, 0x06, ...u16(0), ...u16(0), ...u16(files.length), ...u16(files.length),
      ...u32(offset - cdStart), ...u32(cdStart), ...u16(0)];
    chunks.push(new Uint8Array(end));
    const total = chunks.reduce((s, c) => s + c.length, 0);
    const out = new Uint8Array(total);
    let p = 0;
    chunks.forEach((c) => { out.set(c, p); p += c.length; });
    return out;
  }

  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');

  // ערכות עיצוב לקובץ. צבעי תוכן של המסמך (לא של הממשק).
  const THEMES = {
    classic: { accent: '1F3864', soft: 'F2F2F2', line: 'BFBFBF', muted: '595959' },
    sepia: { accent: '7B4A12', soft: 'FBF3E4', line: 'D9C3A0', muted: '6B5A45' },
    green: { accent: '2E5E3A', soft: 'EEF5EF', line: 'B5CDB9', muted: '4F5F52' },
    mono: { accent: '000000', soft: 'F3F3F3', line: 'A6A6A6', muted: '404040' },
  };
  const PAGES = { a4: [11906, 16838], a5: [8391, 11906], letter: [12240, 15840] };
  const MARGINS = { narrow: 720, normal: 1260, wide: 1700 };

  const DEFAULT_OPTIONS = {
    layout: 'flow',         // flow = שורה ומתחתיה ההערה · table = שתי עמודות · notes = רק ההערות
    font: 'David',
    size: 13,               // נקודות
    theme: 'classic',
    noteStyle: 'box',       // box / italic / quote
    numbering: true,
    cover: true,
    headerFooter: true,
    commentaries: true,
    page: 'a4',
    margins: 'normal',
    summary: true,
  };

  function build(doc, options) {
    const o = { ...DEFAULT_OPTIONS, ...(options || {}) };
    const th = THEMES[o.theme] || THEMES.classic;
    const sz = Math.round(Math.max(9, Math.min(20, o.size)) * 2);
    const small = Math.round(sz * 0.85);
    const tiny = Math.round(sz * 0.75);

    const run = (text, r) => {
      const x = r || {};
      const props = ['<w:rtl/>'];
      if (x.font) props.push(`<w:rFonts w:ascii="${x.font}" w:hAnsi="${x.font}" w:cs="${x.font}"/>`);
      if (x.bold) props.push('<w:b/><w:bCs/>');
      if (x.italic) props.push('<w:i/><w:iCs/>');
      if (x.color) props.push(`<w:color w:val="${x.color}"/>`);
      if (x.size) props.push(`<w:sz w:val="${x.size}"/><w:szCs w:val="${x.size}"/>`);
      return `<w:r><w:rPr>${props.join('')}</w:rPr><w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
    };
    const para = (runs, p) => {
      const x = p || {};
      const pPr = [];
      if (x.style) pPr.push(`<w:pStyle w:val="${x.style}"/>`);
      if (x.keepNext) pPr.push('<w:keepNext/>');
      if (x.pageBefore) pPr.push('<w:pageBreakBefore/>');
      if (x.border) {
        pPr.push(`<w:pBdr><w:right w:val="single" w:sz="18" w:space="8" w:color="${x.border}"/></w:pBdr>`);
      }
      if (x.shade) pPr.push(`<w:shd w:val="clear" w:color="auto" w:fill="${x.shade}"/>`);
      pPr.push('<w:bidi/>');
      if (x.spacing) pPr.push(x.spacing);
      if (x.indent) pPr.push(`<w:ind w:right="${x.indent}"/>`);
      pPr.push(`<w:jc w:val="${x.jc || 'both'}"/>`);
      return `<w:p><w:pPr>${pPr.join('')}</w:pPr>${runs.join('')}</w:p>`;
    };
    const sp = (before, after) => `<w:spacing w:before="${before}" w:after="${after}"/>`;

    const noteParas = (note, extraIndent) => String(note).split(/\n+/).filter((l) => l.trim()).map((line, i, all) => {
      const last = i === all.length - 1;
      if (o.noteStyle === 'italic') {
        return para([run(i ? '' : '✎ ', { color: th.muted, size: small }), run(line, { italic: true, color: th.muted, size: small })],
          { indent: (extraIndent || 0) + 425, spacing: sp(0, last ? 200 : 40) });
      }
      if (o.noteStyle === 'quote') {
        return para([run(line, { color: th.muted, size: small })],
          { indent: (extraIndent || 0) + 283, border: th.accent, spacing: sp(0, last ? 200 : 0) });
      }
      return para([run(line, { size: small })], { indent: extraIndent || 0, shade: th.soft, border: th.line, spacing: sp(i ? 0 : 40, last ? 220 : 0) });
    });

    const commentParas = (comments) => (comments || []).flatMap((c) => [
      para([run(c.title + ': ', { bold: true, color: th.accent, size: tiny }), run(c.text, { color: th.muted, size: tiny })],
        { indent: 425, spacing: sp(0, 80) }),
    ]);

    const body = [];
    // שער
    if (o.cover) {
      body.push(para([run(doc.title, { bold: true, size: sz * 2, color: th.accent })], { jc: 'center', spacing: sp(2400, 240) }));
      if (doc.range) body.push(para([run(doc.range, { size: Math.round(sz * 1.3), color: th.muted })], { jc: 'center', spacing: sp(0, 600) }));
      if (doc.date) body.push(para([run(doc.date, { size: small, color: th.muted })], { jc: 'center', spacing: sp(0, 120) }));
      if (o.summary && doc.stats) body.push(para([run(doc.stats, { size: small, color: th.muted })], { jc: 'center', spacing: sp(0, 0) }));
    } else {
      body.push(para([run(doc.title, { bold: true, size: Math.round(sz * 1.6), color: th.accent })], { style: 'Title', spacing: sp(0, 80) }));
      const sub = [doc.range, doc.date, o.summary ? doc.stats : ''].filter(Boolean).join(' · ');
      if (sub) body.push(para([run(sub, { size: small, color: th.muted })], { spacing: sp(0, 360) }));
    }

    const entries = (doc.entries || []).filter((e) => o.layout !== 'notes' || e.note);
    let lastRef = null;
    let n = 0;
    let firstHeading = true;

    if (o.layout === 'table') {
      const W = (PAGES[o.page] || PAGES.a4)[0] - 2 * (MARGINS[o.margins] || MARGINS.normal);
      const wText = Math.round(W * 0.58);
      const wNote = W - wText;
      const cell = (w, paras, fill) => `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>` : ''}</w:tcPr>${paras.join('') || '<w:p/>'}</w:tc>`;
      let rows = [];
      const flush = () => {
        if (!rows.length) return;
        const bd = `<w:top w:val="single" w:sz="4" w:color="${th.line}"/><w:bottom w:val="single" w:sz="4" w:color="${th.line}"/><w:insideH w:val="single" w:sz="4" w:color="${th.line}"/><w:insideV w:val="single" w:sz="4" w:color="${th.line}"/>`;
        body.push(`<w:tbl><w:tblPr><w:bidiVisual/><w:tblW w:w="${W}" w:type="dxa"/><w:tblBorders>${bd}</w:tblBorders><w:tblCellMar><w:top w:w="80" w:type="dxa"/><w:start w:w="120" w:type="dxa"/><w:bottom w:w="80" w:type="dxa"/><w:end w:w="120" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid><w:gridCol w:w="${wText}"/><w:gridCol w:w="${wNote}"/></w:tblGrid>`
          + `<w:tr><w:trPr><w:tblHeader/></w:trPr>${cell(wText, [para([run('המקור', { bold: true, size: small, color: th.accent })], { spacing: sp(0, 0) })], th.soft)}${cell(wNote, [para([run('ההערה', { bold: true, size: small, color: th.accent })], { spacing: sp(0, 0) })], th.soft)}</w:tr>`
          + rows.join('') + '</w:tbl>');
        body.push(para([], { spacing: sp(0, 120) }));
        rows = [];
      };
      entries.forEach((e) => {
        if (e.ref && e.ref !== lastRef) {
          flush();
          body.push(para([run(e.ref, { bold: true, size: Math.round(sz * 1.15), color: th.accent })],
            { style: 'Heading2', keepNext: true, spacing: sp(firstHeading ? 0 : 240, 100), pageBefore: o.cover && firstHeading }));
          firstHeading = false;
          lastRef = e.ref;
        }
        n++;
        const textRuns = [];
        if (o.numbering) textRuns.push(run(n + '. ', { bold: true, color: th.accent, size: small }));
        textRuns.push(run(e.text, { size: sz }));
        const left = [para(textRuns, { spacing: sp(0, 0) })];
        if (o.commentaries) left.push(...commentParas(e.comments));
        const right = e.note ? String(e.note).split(/\n+/).map((l) => para([run(l, { size: small })], { spacing: sp(0, 0) })) : [];
        rows.push(`<w:tr><w:trPr><w:cantSplit/></w:trPr>${cell(wText, left)}${cell(wNote, right)}</w:tr>`);
      });
      flush();
    } else {
      entries.forEach((e) => {
        if (e.ref && e.ref !== lastRef) {
          body.push(para([run(e.ref, { bold: true, size: Math.round(sz * 1.15), color: th.accent })],
            { style: 'Heading2', keepNext: true, spacing: sp(firstHeading ? 0 : 320, 120), pageBefore: o.cover && firstHeading }));
          firstHeading = false;
          lastRef = e.ref;
        }
        n++;
        const num = o.numbering ? [run(n + '. ', { bold: true, color: th.accent, size: small })] : [];
        if (o.layout === 'notes') {
          body.push(para([...num, run(e.text, { size: tiny, color: th.muted })], { keepNext: true, spacing: sp(0, 40) }));
          body.push(...noteParas(e.note));
          return;
        }
        body.push(para([...num, run(e.text, { size: sz })], { keepNext: !!(e.note || (o.commentaries && e.comments && e.comments.length)), spacing: sp(0, e.note ? 60 : 160) }));
        if (o.commentaries) body.push(...commentParas(e.comments));
        if (e.note) body.push(...noteParas(e.note));
      });
    }
    if (!entries.length) body.push(para([run('אין שורות לייצוא.', { color: th.muted })]));

    const [pw, ph] = PAGES[o.page] || PAGES.a4;
    const mg = MARGINS[o.margins] || MARGINS.normal;
    const hf = o.headerFooter
      ? '<w:headerReference w:type="default" r:id="rId2"/><w:footerReference w:type="default" r:id="rId3"/>' + (o.cover ? '<w:titlePg/>' : '')
      : '';
    const ns = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
    const documentXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + `<w:document ${ns}><w:body>${body.join('')}<w:sectPr>${hf.replace('<w:titlePg/>', '')}<w:pgSz w:w="${pw}" w:h="${ph}"/>`
      + `<w:pgMar w:top="${mg}" w:right="${mg}" w:bottom="${mg}" w:left="${mg}" w:header="600" w:footer="600" w:gutter="0"/>`
      + `${hf.includes('titlePg') ? '<w:titlePg/>' : ''}<w:bidi/></w:sectPr></w:body></w:document>`;

    const field = (instr) => `<w:fldSimple w:instr="${instr}"><w:r><w:rPr><w:rtl/><w:sz w:val="${tiny}"/></w:rPr><w:t>1</w:t></w:r></w:fldSimple>`;
    const headerXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + `<w:hdr ${ns}>${para([run(doc.title + (doc.range ? ' · ' + doc.range : ''), { size: tiny, color: th.muted })],
        { jc: 'center', spacing: sp(0, 0) }).replace('<w:bidi/>', `<w:pBdr><w:bottom w:val="single" w:sz="4" w:space="4" w:color="${th.line}"/></w:pBdr><w:bidi/>`)}</w:hdr>`;
    const footerXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + `<w:ftr ${ns}><w:p><w:pPr><w:bidi/><w:jc w:val="center"/></w:pPr>${run('עמוד ', { size: tiny, color: th.muted })}${field('PAGE')}${run(' מתוך ', { size: tiny, color: th.muted })}${field('NUMPAGES')}</w:p></w:ftr>`;

    const font = esc(o.font || 'David');
    const stylesXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
      + `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:cs="${font}"/>`
      + `<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/><w:lang w:val="he-IL" w:bidi="he-IL"/><w:rtl/></w:rPr></w:rPrDefault>`
      + '<w:pPrDefault><w:pPr><w:bidi/><w:spacing w:after="120" w:line="312" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>'
      + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>'
      + '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:qFormat/></w:style>'
      + '<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:qFormat/>'
      + '<w:pPr><w:keepNext/><w:outlineLvl w:val="1"/></w:pPr></w:style>'
      + '</w:styles>';

    const contentTypes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
      + '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
      + '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>'
      + '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>'
      + '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
      + '</Types>';

    const rels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
      + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
      + '</Relationships>';

    const docRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
      + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>'
      + '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>'
      + '</Relationships>';

    const core = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">'
      + `<dc:title>${esc(doc.title)}</dc:title><dc:creator>חיים למוציאיהם</dc:creator></cp:coreProperties>`;

    return zip([
      { name: '[Content_Types].xml', data: contentTypes },
      { name: '_rels/.rels', data: rels },
      { name: 'docProps/core.xml', data: core },
      { name: 'word/document.xml', data: documentXml },
      { name: 'word/_rels/document.xml.rels', data: docRels },
      { name: 'word/styles.xml', data: stylesXml },
      { name: 'word/header1.xml', data: headerXml },
      { name: 'word/footer1.xml', data: footerXml },
    ]);
  }

  const api = { build, zip, crc32, THEMES, DEFAULT_OPTIONS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.FocusDocx = api;
})(typeof window !== 'undefined' ? window : globalThis);
