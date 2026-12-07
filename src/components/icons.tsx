import type { ReactNode } from "react";

/**
 * Line icons for the Home tab: sidebar, host cards, the host panel. Inline
 * SVG on a 16-unit grid, stroked in `currentColor` — no icon package, which
 * would be tens of KB against the 250 ms cold-start budget (CLAUDE.md §14.5)
 * to draw a dozen marks.
 */
function Svg({ size = 16, children }: { size?: number | undefined; children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className="shrink-0"
    >
      {children}
    </svg>
  );
}

type P = { size?: number };

export const IconServer = ({ size }: P) => (
  <Svg size={size}>
    <rect x="2" y="2.5" width="12" height="4.5" rx="1" />
    <rect x="2" y="9" width="12" height="4.5" rx="1" />
    <path d="M4.5 4.75h.01M4.5 11.25h.01M7 4.75h4.5M7 11.25h4.5" />
  </Svg>
);
export const IconTunnel = ({ size }: P) => (
  <Svg size={size}>
    <path d="M2 11h7.5M7 8.5 9.5 11 7 13.5" />
    <path d="M14 5H6.5M9 2.5 6.5 5 9 7.5" />
  </Svg>
);
export const IconLogs = ({ size }: P) => (
  <Svg size={size}>
    <path d="M4 1.75h5l3 3v9.5H4z" />
    <path d="M9 1.75v3h3M6 8h4M6 10.5h4" />
  </Svg>
);
export const IconDocker = ({ size }: P) => (
  <Svg size={size}>
    <path d="M1.75 8.5h12.5c0 3-2.5 5-6.25 5S1.75 11.5 1.75 8.5z" />
    <path d="M3.5 6h2v2.5h-2zM5.5 6h2v2.5h-2zM7.5 6h2v2.5h-2zM5.5 3.5h2V6h-2z" />
  </Svg>
);
export const IconKube = ({ size }: P) => (
  <Svg size={size}>
    <path d="M8 1.75 13.5 4.5v7L8 14.25 2.5 11.5v-7z" />
    <circle cx="8" cy="8" r="2" />
    <path d="M8 4v2M8 10v2M4.5 6l1.75 1M9.75 9l1.75 1M11.5 6l-1.75 1M6.25 9 4.5 10" />
  </Svg>
);
export const IconDatabase = ({ size }: P) => (
  <Svg size={size}>
    <ellipse cx="8" cy="3.75" rx="5.25" ry="2" />
    <path d="M2.75 3.75v8.5c0 1.1 2.35 2 5.25 2s5.25-.9 5.25-2v-8.5" />
    <path d="M2.75 8c0 1.1 2.35 2 5.25 2s5.25-.9 5.25-2" />
  </Svg>
);
export const IconKey = ({ size }: P) => (
  <Svg size={size}>
    <circle cx="5.5" cy="10.5" r="3" />
    <path d="M7.75 8.25 13.5 2.5M11.5 4.5l1.5 1.5M10 6l1.25 1.25" />
  </Svg>
);
export const IconTerminal = ({ size }: P) => (
  <Svg size={size}>
    <rect x="1.75" y="2.5" width="12.5" height="11" rx="1.5" />
    <path d="M4.5 6.5 6.5 8.25 4.5 10M8 10h3.5" />
  </Svg>
);
export const IconPlus = ({ size }: P) => (
  <Svg size={size}>
    <path d="M8 3v10M3 8h10" />
  </Svg>
);
export const IconSearch = ({ size }: P) => (
  <Svg size={size}>
    <circle cx="7" cy="7" r="4.25" />
    <path d="M10.25 10.25 14 14" />
  </Svg>
);
export const IconPencil = ({ size }: P) => (
  <Svg size={size}>
    <path d="M10.5 2.5 13.5 5.5 5.5 13.5H2.5v-3z" />
  </Svg>
);
export const IconFolder = ({ size }: P) => (
  <Svg size={size}>
    <path d="M1.75 4.25c0-.55.45-1 1-1h3.5l1.5 1.5h5.5c.55 0 1 .45 1 1v6.5c0 .55-.45 1-1 1H2.75c-.55 0-1-.45-1-1z" />
  </Svg>
);
export const IconHome = ({ size }: P) => (
  <Svg size={size}>
    <path d="M2.25 7.25 8 2.5l5.75 4.75" />
    <path d="M3.75 6.25v7.25h8.5V6.25M6.5 13.5V9.75h3v3.75" />
  </Svg>
);
export const IconMenu = ({ size }: P) => (
  <Svg size={size}>
    <path d="M2.5 4h11M2.5 8h11M2.5 12h11" />
  </Svg>
);
export const IconClose = ({ size }: P) => (
  <Svg size={size}>
    <path d="M4 4l8 8M12 4l-8 8" />
  </Svg>
);
export const IconPanelClose = ({ size }: P) => (
  <Svg size={size}>
    <path d="M13.5 2.5v11M2.5 8h8M7.5 5l3 3-3 3" />
  </Svg>
);
export const IconTrash = ({ size }: P) => (
  <Svg size={size}>
    <path d="M2.75 4.25h10.5M6.25 4.25V2.75h3.5v1.5M4 4.25l.75 9.5h6.5l.75-9.5" />
  </Svg>
);
export const IconFile = ({ size }: P) => (
  <Svg size={size}>
    <path d="M4 1.75h5l3 3v9.5H4z" />
    <path d="M9 1.75v3h3" />
  </Svg>
);
export const IconLink = ({ size }: P) => (
  <Svg size={size}>
    <path d="M6.75 9.25a2.5 2.5 0 0 0 3.5 0l2-2a2.5 2.5 0 0 0-3.5-3.5l-.5.5" />
    <path d="M9.25 6.75a2.5 2.5 0 0 0-3.5 0l-2 2a2.5 2.5 0 0 0 3.5 3.5l.5-.5" />
  </Svg>
);
export const IconLaptop = ({ size }: P) => (
  <Svg size={size}>
    <rect x="3" y="3" width="10" height="7" rx="1" />
    <path d="M1.5 12.75h13" />
  </Svg>
);
export const IconArrowLeft = ({ size }: P) => (
  <Svg size={size}>
    <path d="M13 8H3M7 4 3 8l4 4" />
  </Svg>
);
export const IconArrowRight = ({ size }: P) => (
  <Svg size={size}>
    <path d="M3 8h10M9 4l4 4-4 4" />
  </Svg>
);
export const IconArrowUp = ({ size }: P) => (
  <Svg size={size}>
    <path d="M8 13V3M4 7l4-4 4 4" />
  </Svg>
);
export const IconRefresh = ({ size }: P) => (
  <Svg size={size}>
    <path d="M13 8a5 5 0 1 1-1.5-3.55" />
    <path d="M13 2.5v3h-3" />
  </Svg>
);
export const IconDots = ({ size }: P) => (
  <Svg size={size}>
    <path d="M3.5 8h.01M8 8h.01M12.5 8h.01" strokeWidth={2.25} />
  </Svg>
);
export const IconChevronDown = ({ size }: P) => (
  <Svg size={size}>
    <path d="M4 6l4 4 4-4" />
  </Svg>
);
export const IconLock = ({ size }: P) => (
  <Svg size={size}>
    <rect x="3.25" y="7" width="9.5" height="6.75" rx="1" />
    <path d="M5.25 7V5a2.75 2.75 0 0 1 5.5 0v2" />
  </Svg>
);

/** API client: angle brackets around a slash. */
export const IconApi = ({ size }: P) => (
  <Svg size={size}>
    <path d="M5 4.5 1.5 8 5 11.5M11 4.5 14.5 8 11 11.5M9.25 3 6.75 13" />
  </Svg>
);

/** Snippets: a code block with braces. */
export const IconSnippet = ({ size }: P) => (
  <Svg size={size}>
    <path d="M5.5 2.5H4.75c-.7 0-1.25.55-1.25 1.25v2.5L2 8l1.5 1.75v2.5c0 .7.55 1.25 1.25 1.25h.75" />
    <path d="M10.5 2.5h.75c.7 0 1.25.55 1.25 1.25v2.5L14 8l-1.5 1.75v2.5c0 .7-.55 1.25-1.25 1.25h-.75" />
  </Svg>
);

/** Known hosts: a shield with a tick. */
export const IconShield = ({ size }: P) => (
  <Svg size={size}>
    <path d="M8 1.75 13 3.5v4c0 3-2.1 5.4-5 6.75C5.1 12.9 3 10.5 3 7.5v-4z" />
    <path d="M5.75 8 7.25 9.5 10.25 6.5" />
  </Svg>
);

/** A play triangle: run. */
export const IconPlay = ({ size }: P) => (
  <Svg size={size}>
    <path d="M5 3.25v9.5L12.5 8z" />
  </Svg>
);

/** A square: stop. */
export const IconStop = ({ size }: P) => (
  <Svg size={size}>
    <rect x="4" y="4" width="8" height="8" rx="1" />
  </Svg>
);

/** Two arrows up and down: file transfer. */
export const IconTransfer = ({ size }: P) => (
  <Svg size={size}>
    <path d="M5 13V3M2.5 5.5 5 3l2.5 2.5M11 3v10M8.5 10.5 11 13l2.5-2.5" />
  </Svg>
);

/** Copy: two overlapping sheets. */
export const IconCopy = ({ size }: P) => (
  <Svg size={size}>
    <rect x="5.5" y="5.5" width="8" height="8" rx="1.25" />
    <path d="M10.5 3.25v-.5c0-.7-.55-1.25-1.25-1.25h-5.5c-.7 0-1.25.55-1.25 1.25v5.5c0 .7.55 1.25 1.25 1.25h.5" />
  </Svg>
);
