import React from 'react';

const icons = {
  hub: <><path d="M12 7v3m0 4v3m-5-5h3m4 0h3" /><circle cx="12" cy="12" r="2" /><path d="M9 3h6v4H9zm0 14h6v4H9zM3 9h4v6H3zm14 0h4v6h-4z" /></>,
  workflow: <><rect x="3" y="3" width="6" height="6" rx="1" /><rect x="15" y="3" width="6" height="6" rx="1" /><rect x="9" y="15" width="6" height="6" rx="1" /><path d="M6 9v2a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V9m-6 3v3" /></>,
  calendar: <><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M7 3v4m10-4v4M3 10h18m-13 5h2m4 0h2" /></>,
  key: <path d="M14 3a6 6 0 0 0-5.5 8.4L3 17v4h4l2-2v-2h2l2.6-2.6A6 6 0 1 0 14 3zm2.5 5h.01" />,
  device: <><rect x="4" y="5" width="16" height="11" rx="1" /><path d="M2 19h20" /></>,
  refresh: <><path d="M20 11a8 8 0 0 0-14-5L3 9m0-5v5h5m-4 4a8 8 0 0 0 14 5l3-3m0 5v-5h-5" /></>,
  search: <><circle cx="10.5" cy="10.5" r="5.5" /><path d="m15 15 5 5" /></>,
  arrow: <path d="M4 12h15m-6-6 6 6-6 6" />,
  back: <path d="M20 12H5m6-6-6 6 6 6" />,
  external: <path d="M13 4h7v7m0-7-9 9m7 0v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h6" />,
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M5 12h14" />,
  settings: <><path d="M3 6h18M3 12h18M3 18h18" /><path d="M8 4v4m8 2v4m-6 2v4" strokeWidth="2.5" /></>,
  clock: <><circle cx="12" cy="12" r="8" /><path d="M12 7v5l3 2" /></>,
};

export default function Icon({ name }) {
  return <svg aria-hidden="true" className="hub-icon" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">{icons[name]}</svg>;
}
