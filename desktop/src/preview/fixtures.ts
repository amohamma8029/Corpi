import type { Message, Note } from "../workspace/Conversation";
import type { AttachmentSource } from "../workspace/Composer";

const fieldReportTitle = "Tidepool field report.pdf";
const observation = "The north pool cooled from 21 to 16 C during the afternoon survey.";
const protocol = "The team recorded the water temperature at the same depth on both visits.";

export interface PreviewPdf {
  id: string;
  title: string;
  loadBytes: (signal: AbortSignal) => Promise<Uint8Array>;
}

export type PreviewSource = AttachmentSource & {
  detail: string;
} & (
  | { status: "unavailable"; issue: string }
  | { status: "preparing" | "ready"; pdf: PreviewPdf }
);

const fieldReportPdf: PreviewPdf = {
  id: "field-report",
  title: fieldReportTitle,
  loadBytes: async (signal) => samplePdfBytes(signal, "Tidepool field report", "North pool observations", observation, protocol),
};

const salinity = "Salinity was recorded before and after the afternoon tide.";
export const importedSamplePdf: PreviewPdf = {
  id: "sample-import",
  title: "Rock pool salinity log.pdf",
  loadBytes: async (signal) => samplePdfBytes(
    signal, "Rock pool salinity log", "Sampling notes",
    salinity,
    "This is a fictional import for the workspace preview.",
  ),
};

function samplePdf(id: string, title: string, heading: string, line: string, secondLine: string): PreviewPdf {
  return { id, title, loadBytes: async (signal) => samplePdfBytes(signal, title.slice(0, -4), heading, line, secondLine) };
}

const southReading = "16:05 - Water temperature 18 C at the same marker.";
const southPoolPdf = samplePdf("south-pool", "South pool log.pdf", "South pool readings",
  "10:55 - Water temperature 20 C at the marker post.", southReading);
const lowWater = "Low water at 14:52. Predicted height: 0.6 m.";
const tidesPdf = samplePdf("tide-tables", "Tide tables, March.pdf", "Afternoon low water",
  lowWater, "Record observed tide times alongside the predictions.");
const depthMarker = "Use the depth marker on both visits.";
const methodPdf = samplePdf("method-sheet", "Survey method sheet.pdf", "Sampling method",
  "Check the probe against the reference bath.", depthMarker);
const wind = "14:00 - Air temperature 17 C. Wind north-west at 12 knots.";
const weatherPdf = samplePdf("weather", "Weather station export.pdf", "Afternoon observations",
  wind, "Conditions remained steady through the afternoon check.");
function citeSample(pdf: PreviewPdf, excerpt: string) {
  return { id: `${pdf.id}-2`, sourceId: pdf.id, title: pdf.title, page: 2, excerpt };
}

const fieldCitation = citeSample(fieldReportPdf, observation);
const protocolCitation = { ...fieldCitation, id: "field-protocol-2", excerpt: protocol };
const southCitation = citeSample(southPoolPdf, southReading);
const tidesCitation = citeSample(tidesPdf, lowWater);
const methodCitation = citeSample(methodPdf, depthMarker);
const weatherCitation = citeSample(weatherPdf, wind);
const salinityCitation = citeSample(importedSamplePdf, salinity);

export const citationPdfs: ReadonlyMap<string, PreviewPdf> = new Map([
  [fieldCitation.id, fieldReportPdf], [protocolCitation.id, fieldReportPdf],
  [southCitation.id, southPoolPdf], [tidesCitation.id, tidesPdf], [methodCitation.id, methodPdf],
  [weatherCitation.id, weatherPdf], [salinityCitation.id, importedSamplePdf],
]);

function readySource(pdf: PreviewPdf, description: string): PreviewSource {
  return { id: pdf.id, title: pdf.title, status: "ready", pdf, detail: `2 pages · ${description}` };
}

export const recoveredSamples = [
  readySource({
    id: "scanned-appendix", title: "ملحق المسح · Scanned survey appendix.pdf",
    loadBytes: async signal => samplePdfBytes(signal, "Scanned survey appendix", "Survey appendix",
      "Fictional copy of the survey appendix.", "Sampling station: north pool."),
  }, "Survey appendix"),
  readySource(samplePdf("transect", "Estuary transect.pdf", "Estuary transect",
    "Fictional survey stations.", "Station one: estuary mouth."), "Survey stations"),
];

export const coastalSources: readonly PreviewSource[] = [
  {
    id: "scanned-appendix", title: "ملحق المسح · Scanned survey appendix.pdf", status: "unavailable",
    issue: "No saved copy", detail: "The original copy is missing from this notebook.",
  },
  {
    id: "transect", title: "Estuary transect.pdf", status: "unavailable",
    issue: "Import stopped", detail: "The upload stopped before a complete PDF was saved.",
  },
  readySource(fieldReportPdf, "North pool observations"),
  readySource(southPoolPdf, "Before and after low water"),
  readySource(tidesPdf, "March predictions"),
  readySource(methodPdf, "Probe and depth checks"),
  readySource(weatherPdf, "Afternoon conditions"),
];

export const samplePassages = [fieldCitation, southCitation, tidesCitation, methodCitation, weatherCitation, salinityCitation]
  .map((citation) => ({ sourceId: citation.sourceId, citation, text: citation.excerpt }));

const initialAnswer: Message = {
  id: "tidepool-answer",
  role: "answer",
  paragraphs: [
    { lead: "The north pool cooled by five degrees.", text: "The field report records 21 °C at the first visit and 16 °C in the afternoon.", citations: [fieldCitation] },
    { text: "Both readings were taken at the same depth, so they’re comparable." },
    { text: "An older notebook entry mentions wind. I’d leave that detail out of the field notes.", citations: [{ id: "missing", title: "Archived observation" }] },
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
      { id: "tidepool", title: "Afternoon tidepool survey", messages: [
        { id: "tidepool-question", role: "question", paragraphs: [{ text: "Summarize the north pool readings for my field notes." }] },
        initialAnswer,
        { id: "south-follow-up", role: "question", paragraphs: [{ text: "And the south pool? Check the timing before comparing them." }] },
        { id: "south-answer", role: "answer", paragraphs: [
          { lead: "The south pool cooled from 20 °C to 18 °C.", text: "Those readings were at 10:55 and 16:05. I’d report the pools separately.", citations: [southCitation] },
          { text: "The tide tables put low water at 14:52 that day.", citations: [tidesCitation] },
        ] },
      ] },
      { id: "methods", title: "Survey method", messages: [
        { id: "method-question", role: "question", paragraphs: [{ text: "How did we compare the two readings?" }] },
        { id: "method-answer", role: "answer", paragraphs: [{ text: protocol, citations: [protocolCitation] }] },
      ] },
    ],
    notes: [
      { id: initialAnswer.id, title: "North pool cooling", origin: { id: "tidepool", title: "Afternoon tidepool survey" },
        message: initialAnswer },
      { id: "sample-reminder", title: "Before the next survey", example: true, message: {
        id: "reminder", role: "answer", paragraphs: [{ text: "Bring the depth marker so measurements are comparable." }],
      } },
      { id: "sample-tides", title: "Questions for the tide tables", message: {
        id: "tide-notes", role: "answer", paragraphs: [{
          text: "Does low water at 14:52 explain the gap between the two pools? Check whether the south pool readings were later than planned.",
          citations: [tidesCitation],
        }],
      } },
    ],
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
