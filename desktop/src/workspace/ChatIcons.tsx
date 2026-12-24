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

export function ChatBookAvatar() {
  return <svg aria-hidden="true" width="13" height="13" viewBox="0 8 44 44">
    <path fill="#244f88" d="M0 8h44v44H0z" />
    <path d="M-3 37Q18 40 19 18T47 3M-3 42Q22 46 23 22T47 9M-3 48Q27 51 28 27T47 16M-3 54Q30 56 33 33T47 23"
      fill="none" stroke="#9dd3e0" strokeWidth="2" />
  </svg>;
}
