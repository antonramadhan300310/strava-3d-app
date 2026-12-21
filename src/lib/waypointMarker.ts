import { waypointCategoryMeta, type HikeWaypoint } from './hikeWaypoints';

export type WaypointPinOptions = {
  /** Draws the waypoint name next to the icon; false keeps dense routes readable. */
  showLabel?: boolean;
};

const ICON_SIZE = 13;

function iconMarkup(accent: string, inner: string): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="${ICON_SIZE}" height="${ICON_SIZE}" ` +
    `fill="none" stroke="${accent}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
    `${inner}</svg>`
  );
}

/**
 * Category pin used by the 3D flyover. HTML markers never reach the WebGL
 * buffer, so these pins stay out of the MP4 export by design.
 */
export function createWaypointPinElement(
  waypoint: HikeWaypoint,
  options: WaypointPinOptions = {},
): HTMLDivElement {
  const meta = waypointCategoryMeta(waypoint.category);
  const showLabel = options.showLabel !== false;

  const root = document.createElement('div');
  root.setAttribute('aria-hidden', 'true');
  root.style.cssText = [
    'position:relative',
    'display:flex',
    'flex-direction:column',
    'align-items:center',
    'pointer-events:none',
  ].join(';');

  const pill = document.createElement('div');
  pill.style.cssText = [
    'display:flex',
    'align-items:center',
    `gap:${showLabel ? 5 : 0}px`,
    `padding:${showLabel ? '3px 8px' : '3px'}`,
    'border-radius:9999px',
    'background:rgba(12,14,18,0.88)',
    `border:1.5px solid ${meta.accent}`,
    'box-shadow:0 2px 8px rgba(0,0,0,0.45)',
    'color:#FFFFFF',
    'font-family:var(--font-plus-jakarta),system-ui,sans-serif',
    'font-size:10.5px',
    'font-weight:700',
    'line-height:1',
    'white-space:nowrap',
  ].join(';');

  const icon = document.createElement('span');
  icon.style.cssText = 'display:flex;align-items:center;justify-content:center;';
  icon.innerHTML = iconMarkup(meta.accent, meta.iconSvg);
  pill.appendChild(icon);

  if (showLabel) {
    const label = document.createElement('span');
    label.textContent = waypoint.name;
    pill.appendChild(label);
  }

  const pointer = document.createElement('div');
  pointer.style.cssText = [
    'width:0',
    'height:0',
    'border-left:5px solid transparent',
    'border-right:5px solid transparent',
    `border-top:6px solid ${meta.accent}`,
    'margin-top:-1px',
  ].join(';');

  root.append(pill, pointer);
  return root;
}
