export interface PdfFixture {
  filename: string;
  kind: "text" | "search-text" | "saved-passages" | "raster" | "invalid";
  variant?: number;
}

// Self-contained so the same function can construct the File inside the webview.
// Passing only a descriptor avoids multi-megabyte WebDriver request bodies.
export function pdfFixtureBytes(fixture: PdfFixture): Uint8Array {
  if (fixture.kind === "invalid") {
    return new TextEncoder().encode("%PDF-1.4\nCorpi invalid viewer fixture\n%%EOF\n");
  }
  let objects: string[];
  if (fixture.kind === "text" || fixture.kind === "search-text") {
    const firstText = "BT /F1 8 Tf 15 150 Td 12 TL (The observatory commissioned a study) Tj T* (of nocturnal visits by native bats.) Tj T* (A team kept an acoustic record each) Tj T* (evening during the summer months.) Tj ET";
    const secondText = "BT /F1 8 Tf 15 150 Td 12 TL (The experiment measured rainfall) Tj T* (and soil moisture across study sites.) Tj T* (Researchers compared daily readings) Tj T* (to understand the seasonal changes.) Tj ET";
    const first = "q 0.2 0.5 0.8 rg 0 0 200 200 re f Q\n" + (fixture.kind === "search-text" ? firstText : "BT /F1 18 Tf 20 100 Td (Corpi page one) Tj ET");
    const second = "q 0.8 0.2 0.3 rg 0 0 200 200 re f Q\n" + (fixture.kind === "search-text" ? secondText : "BT /F1 18 Tf 20 100 Td (Corpi page two) Tj ET");
    objects = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 5 0 R /Resources << /Font << /F1 7 0 R >> >> >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 6 0 R /Resources << /Font << /F1 7 0 R >> >> >>",
      `<< /Length ${first.length} >>\nstream\n${first}\nendstream`,
      `<< /Length ${second.length} >>\nstream\n${second}\nendstream`,
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ];
  } else if (fixture.kind === "saved-passages") {
    const cover = "BT /F1 18 Tf 52 450 Td 26 TL (Coastal observatory field report) Tj T* (Baseline measurements began last spring.) Tj ET";
    const rotated = [
      "BT /F1 15 Tf 0 1 -1 0 150 161 Tm 21 TL (The tidewater beacon flashed at dusk.) Tj",
      "T* (Observers logged the signal for three evenings.) Tj ET",
      "BT /F1 15 Tf 0 1 -1 0 320 161 Tm 21 TL (The eastern station reported a second signal.) Tj",
      "T* (The team verified it against the shore log.) Tj ET",
    ].join("\n");
    const uncertain = "BT /F1 9 Tf 20 138 Td 13 TL (The periscope record is kept) Tj T* (at the northern station.) Tj ET";
    objects = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 550 520] /Contents 6 0 R /Resources << /Font << /F1 9 0 R >> >> >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /CropBox [40 100 540 700] /Rotate 90 /Contents 7 0 R /Resources << /Font << /F1 9 0 R >> >> >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 235 190] /UserUnit 2 /Contents 8 0 R /Resources << /Font << /F1 9 0 R >> >> >>",
      ...[cover, rotated, uncertain].map(text => `<< /Length ${text.length} >>\nstream\n${text}\nendstream`),
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ];
  } else {
    const stream = "q 1700 0 0 1700 0 0 cm /Image1 Do Q";
    const image = `${"cc8855".repeat(512 * 512)}>`;
    objects = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 1700 1700] /Contents 4 0 R /Resources << /XObject << /Image1 5 0 R >> >> >>",
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      `<< /Type /XObject /Subtype /Image /Width 512 /Height 512 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${image.length} /Filter /ASCIIHexDecode >>\nstream\n${image}\nendstream`,
    ];
  }
  // Changing the filename alone still imports the same bytes into a notebook.
  let body = fixture.variant === undefined ? "%PDF-1.4\n" : `%PDF-1.4\n% Native fixture ${fixture.variant}\n`;
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  if (fixture.kind === "raster") {
    // Valid PDF comment padding before xref exercises a full-file near-25-MB transfer.
    body += `%${"p".repeat(24_999_000 - body.length)}\n`;
  }
  const xref = body.length;
  body += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(body);
}
