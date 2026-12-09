import { MouseSensor, TouchSensor } from '@dnd-kit/core'
import type { MouseEvent, TouchEvent } from 'react'

/**
 * Drag sensors that leave controls alone. A press on an element marked `data-no-drag`
 * (icon buttons inside a draggable row or tab) never starts a drag, so a click that wobbles
 * a few pixels still lands as a click instead of being eaten by the drag threshold.
 * Presses that only reach the draggable through React's tree (a portaled menu rendered
 * inside it) are ignored for the same reason.
 */
function startsDrag(e: MouseEvent | TouchEvent): boolean {
  const target = e.target as Element | null
  const owner = e.currentTarget as Node | null
  if (!target || !owner || !owner.contains(target)) return false
  return !target.closest('[data-no-drag]')
}

export class ClickSafeMouseSensor extends MouseSensor {
  static activators = [{
    eventName: 'onMouseDown' as const,
    handler: (e: MouseEvent, opts: Parameters<typeof MouseSensor.activators[0]['handler']>[1]) =>
      startsDrag(e) && MouseSensor.activators[0].handler(e, opts),
  }]
}

export class ClickSafeTouchSensor extends TouchSensor {
  static activators = [{
    eventName: 'onTouchStart' as const,
    handler: (e: TouchEvent, opts: Parameters<typeof TouchSensor.activators[0]['handler']>[1]) =>
      startsDrag(e) && TouchSensor.activators[0].handler(e, opts),
  }]
}
