const paths = {
  send: "M3 11.5 20.5 4l-5.8 16-4.1-6.2L3 11.5ZM10.6 13.8 20.5 4",
  stop: "M6.5 6.5h11v11h-11z",
  copy: "M8 8h12v12H8zM16 5V4H4v12h1",
  pane: "M3 5h18v14H3zM14 5v14",
  back: "m10 6-6 6 6 6M4 12h16",
};

export function ChatIcon({ name }: { name: keyof typeof paths }) {
  return <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[name]} />
  </svg>;
}
