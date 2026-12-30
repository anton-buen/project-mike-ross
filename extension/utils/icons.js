/**
 * Ross — Uniform Monochrome Inline SVG Icon Factory
 *
 * Constructs every dynamic vector icon strictly via `document.createElementNS`
 * (`0` `.innerHTML` usage, `0` Unicode emojis or dingbats).
 *
 * Shared Stroke Contract:
 * - Size: `16x16` or `18x18`
 * - `viewBox="0 0 24 24"`, `fill="none"`, `stroke="currentColor"`
 * - `stroke-width="1.75"`, `stroke-linecap="round"`, `stroke-linejoin="round"`
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Declarative vector primitive definitions keyed by icon name.
 */
const ICON_SHAPES = Object.freeze({
  microphone: [
    ['rect', { x: '9', y: '2', width: '6', height: '11', rx: '3' }],
    ['path', { d: 'M5 10a7 7 0 0 0 14 0' }],
    ['line', { x1: '12', y1: '17', x2: '12', y2: '21' }]
  ],
  crop: [
    ['path', { d: 'M6 2v14a2 2 0 0 0 2 2h14' }],
    ['path', { d: 'M18 22V8a2 2 0 0 0-2-2H2' }]
  ],
  scan: [
    ['path', { d: 'M4 7V5a2 2 0 0 1 2-2h2' }],
    ['path', { d: 'M16 3h2a2 2 0 0 1 2 2v2' }],
    ['path', { d: 'M20 17v2a2 2 0 0 1-2 2h-2' }],
    ['path', { d: 'M8 21H6a2 2 0 0 1-2-2v-2' }],
    ['line', { x1: '7', y1: '9', x2: '17', y2: '9' }],
    ['line', { x1: '7', y1: '13', x2: '15', y2: '13' }],
    ['line', { x1: '7', y1: '17', x2: '12', y2: '17' }]
  ],
  search: [
    ['circle', { cx: '11', cy: '11', r: '7.5' }],
    ['line', { x1: '20', y1: '20', x2: '16.35', y2: '16.35' }]
  ],
  layoutTabs: [
    ['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }],
    ['line', { x1: '3', y1: '9', x2: '21', y2: '9' }],
    ['line', { x1: '9', y1: '4', x2: '9', y2: '9' }],
    ['line', { x1: '15', y1: '4', x2: '15', y2: '9' }]
  ],
  layoutOmnibox: [
    ['rect', { x: '3', y: '5', width: '18', height: '14', rx: '3' }],
    ['line', { x1: '7', y1: '10', x2: '17', y2: '10' }],
    ['line', { x1: '7', y1: '14', x2: '13', y2: '14' }]
  ],
  settings: [
    ['circle', { cx: '12', cy: '12', r: '3' }],
    [
      'path',
      {
        d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.08a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z'
      }
    ]
  ],
  submitArrow: [
    ['line', { x1: '12', y1: '19', x2: '12', y2: '5' }],
    ['polyline', { points: '6 11 12 5 18 11' }]
  ],
  externalArrow: [
    ['line', { x1: '7', y1: '17', x2: '17', y2: '7' }],
    ['polyline', { points: '8 7 17 7 17 16' }]
  ],
  check: [['polyline', { points: '20 6 9 17 4 12' }]],
  trash: [
    ['polyline', { points: '3 6 5 6 21 6' }],
    ['path', { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' }],
    ['path', { d: 'M10 11v6' }],
    ['path', { d: 'M14 11v6' }],
    ['path', { d: 'M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2' }]
  ],
  chevronDown: [['polyline', { points: '6 9 12 15 18 9' }]],
  close: [
    ['line', { x1: '18', y1: '6', x2: '6', y2: '18' }],
    ['line', { x1: '6', y1: '6', x2: '18', y2: '18' }]
  ],
  edit: [
    ['path', { d: 'M12 20h9' }],
    ['path', { d: 'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z' }]
  ]
});

/**
 * Builds a uniform monochrome `<svg>` element (`16x16` or `18x18`) using DOM namespaces.
 *
 * @param {keyof typeof ICON_SHAPES} name
 * @param {16 | 18} [size]
 * @param {string} [className]
 * @returns {SVGSVGElement}
 */
export function createIconSvg(name, size = 16, className = '') {
  const pixelSize = size === 18 ? '18' : '16';
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', pixelSize);
  svg.setAttribute('height', pixelSize);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  if (className) {
    svg.setAttribute('class', className);
  }

  const shapes = ICON_SHAPES[name] || ICON_SHAPES.check;
  for (const [tag, attrs] of shapes) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [attrKey, attrVal] of Object.entries(attrs)) {
      node.setAttribute(attrKey, attrVal);
    }
    svg.appendChild(node);
  }

  return svg;
}
