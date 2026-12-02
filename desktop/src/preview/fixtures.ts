import type { Citation, Message, Note } from "../workspace/Conversation";

const fieldReportTitle = "Tidepool field report.pdf";
const observation = "The north pool cooled from 21 to 16 C during the afternoon survey.";
const protocol = "The team recorded the water temperature at the same depth on both visits.";
export const fieldCitation: Citation = { id: "field-report-2", title: fieldReportTitle, page: 2 };

export interface PreviewPdf {
  id: string;
  title: string;
  loadBytes: (signal: AbortSignal) => Promise<Uint8Array>;
}

export const fieldReportPdf: PreviewPdf = {
  id: "field-report",
  title: fieldReportTitle,
  loadBytes: async (signal) => samplePdfBytes(signal, "Tidepool field report", "North pool observations", observation, protocol),
};

export const importedSamplePdf: PreviewPdf = {
  id: "sample-import",
  title: "Rock pool salinity log.pdf",
  loadBytes: async (signal) => samplePdfBytes(
    signal, "Rock pool salinity log", "Sampling notes",
    "Salinity was recorded before and after the afternoon tide.",
    "This is a fictional import for the workspace preview.",
  ),
};

const initialAnswer: Message = {
  id: "tidepool-answer",
  role: "answer",
  paragraphs: [
    { text: "The north pool cooled by five degrees between the two measurements. The field report records 21 °C at the first visit and 16 °C in the afternoon.", citations: [fieldCitation] },
    { text: "The team measured at a consistent depth, which makes the two readings comparable. The report describes the observations for this pool; it does not establish that the nearby pools changed by the same amount." },
    { text: "An older notebook entry mentions wind, but its original is unavailable. Treat that detail as unverified.", citations: [{ id: "missing", title: "Archived observation" }] },
  ],
};

interface SampleNotebook {
  id: string;
  title: string;
  conversations: { id: string; title: string; messages: Message[] }[];
  notes: Note[];
}

export const sampleNotebooks: SampleNotebook[] = [
  {
    id: "coast",
    title: "Coastal fieldwork",
    conversations: [
      { id: "tidepool", title: "What changed at low tide?", messages: [
        { id: "tidepool-question", role: "question", paragraphs: [{ text: "What changed in the north tidepool during the afternoon survey?" }] },
        initialAnswer,
      ] },
      { id: "methods", title: "Survey method", messages: [
        { id: "method-question", role: "question", paragraphs: [{ text: "How did we compare the two readings?" }] },
        { id: "method-answer", role: "answer", paragraphs: [{ text: protocol, citations: [fieldCitation] }] },
      ] },
    ],
    notes: [{ id: "sample-reminder", title: "Before the next survey", message: {
      id: "reminder", role: "answer", paragraphs: [{ text: "Bring the depth marker so measurements are comparable." }],
    } }],
  },
  {
    id: "orchard",
    title: "دفتر الحديقة · Orchard notes",
    conversations: [{ id: "trees", title: "Spring observations", messages: [
      { id: "trees-question", role: "question", paragraphs: [{ text: "أين ظهرت أولى الأزهار؟ Where did the first blossoms appear?" }] },
      { id: "trees-answer", role: "answer", paragraphs: [{ text: "The fictional orchard log lists the wall-side trees first." }] },
    ] }],
    notes: [],
  },
];

function samplePdfBytes(signal: AbortSignal, title: string, heading: string, line: string, secondLine: string) {
  signal.throwIfAborted();
  const streams = [
    `BT /F1 26 Tf 48 710 Td (${title}) Tj 0 -42 Td /F1 13 Tf (Fictional Corpi workspace preview) Tj ET`,
    `BT /F1 24 Tf 48 710 Td (${heading}) Tj 0 -44 Td /F1 13 Tf (${line}) Tj 0 -28 Td (${secondLine}) Tj ET`,
  ];
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    ...streams.map((_, index) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${5 + index} 0 R /Resources << /Font << /F1 7 0 R >> >> >>`),
    ...streams.map((stream) => `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, "0");
  });
  const xref = pdf.length;
  pdf += `xref\n0 8\n0000000000 65535 f \n${offsets.map((offset) => `${offset} 00000 n \n`).join("")}`;
  pdf += `trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  // All PDF object strings are ASCII, so character offsets equal byte offsets.
  return new TextEncoder().encode(pdf);
}
