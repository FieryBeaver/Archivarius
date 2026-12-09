import { DndContext, closestCenter, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core'
import { SortableContext, horizontalListSortingStrategy, useSortable } from '@dnd-kit/sortable'
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { ClickSafeMouseSensor, ClickSafeTouchSensor } from '../../components/dndSensors'
import Popover from '../../components/Popover'
import { EyeGlyph, EyeOffGlyph, TrashGlyph } from '../../components/UiIcons'
import { VISIBILITIES, VISIBILITY_LABELS, asVisibility, type Visibility } from '../../lib/visibility'

export interface TabItem {
  id: string
  title: string
  visibleTo?: Visibility
  /** Set on map tabs: the menu offers "Open map page". */
  map?: { mapPageId: string } | null
}

interface TabBarProps {
  /** Empty for a legacy single-doc page: only the add affordance is shown. */
  tabs: TabItem[]
  activeId: string | null
  canEdit: boolean
  /** Offer "Owners only" (an editor choosing it would lock themselves out). */
  canOwnerOnly: boolean
  renamingId: string | null
  onSelect(id: string): void
  /** Opens the add-tab menu anchored to the + button. */
  onAdd(anchor: DOMRect): void
  onStartRename(id: string): void
  /** title === null cancels the rename. */
  onRename(id: string, title: string | null): void
  onDelete(id: string): void
  onSetVisibility(id: string, visibleTo: Visibility): void
  /** Map tabs: navigate to the linked map page. */
  onOpenMap?(id: string): void
  /** Reorder: put tab `id` right before / after tab `targetId` (both in `tabs`). */
  onMove(id: string, targetId: string, side: 'before' | 'after'): void
}

const MAX_TITLE = 60
/** An armed delete reverts on its own when it wasn't armed by a hovering mouse (touch, keyboard, menu). */
const CONFIRM_MS = 3000
/** A confirm click this soon after arming is the second half of a double-click, not a decision. */
const DOUBLE_CLICK_MS = 300

const VISIBILITY_HINTS: Record<Visibility, string> = {
  all: 'Players see this tab',
  editors: 'Hidden from players',
  owners: 'Hidden from players and editors',
}

function RenameInput({ tab, onDone }: { tab: TabItem; onDone(title: string | null): void }) {
  const done = useRef(false)
  const finish = (title: string | null) => {
    if (done.current) return
    done.current = true
    onDone(title)
  }
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(e.currentTarget.value) }
    else if (e.key === 'Escape') { e.preventDefault(); finish(null) }
  }
  return (
    <input className="doc-tab-input" defaultValue={tab.title} maxLength={MAX_TITLE} aria-label="Tab name"
      autoFocus onFocus={(e) => e.currentTarget.select()} onKeyDown={onKeyDown}
      onBlur={(e) => finish(e.currentTarget.value)}
      size={Math.max(6, Math.min(tab.title.length + 1, 24))} />
  )
}

/** One draggable tab (horizontal only); click/double-click/right-click keep working below the 5px threshold. */
function SortableTab({ id, disabled, className, onContextMenu, onMouseEnter, onMouseLeave, children }: {
  id: string; disabled: boolean; className: string; onContextMenu(e: MouseEvent): void
  onMouseEnter(): void; onMouseLeave(): void; children: ReactNode
}) {
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id, disabled })
  const style = {
    transform: transform ? `translate3d(${transform.x}px, 0, 0)` : undefined,
    transition,
  } as CSSProperties
  // Only the pointer listeners: dnd-kit's `attributes` would turn the wrapper into a role="button".
  return (
    <div ref={setNodeRef} style={style} {...listeners} onContextMenu={onContextMenu}
      onMouseEnter={onMouseEnter} onMouseLeave={onMouseLeave}
      className={`${className}${isDragging ? ' dragging' : ''}`}>
      {children}
    </div>
  )
}

/** Document tab strip between the page header and the editor. */
export default function TabBar({
  tabs, activeId, canEdit, canOwnerOnly, renamingId, onSelect, onAdd, onStartRename, onRename, onDelete,
  onSetVisibility, onOpenMap, onMove,
}: TabBarProps) {
  // The tab whose trash button is armed: it reads "Delete?" and the next click deletes.
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const confirmTimer = useRef<number | undefined>(undefined)
  const armedAt = useRef(0)
  const [menu, setMenu] = useState<{ id: string; anchor: DOMRect } | null>(null)
  const deletable = canEdit && tabs.length > 1
  const menuTab = menu ? tabs.find((t) => t.id === menu.id) ?? null : null
  const menuIndex = menuTab ? tabs.indexOf(menuTab) : -1
  // Same activation as the sidebar tree: mouse after a 5px move, touch after a 250ms press
  // (so swiping the strip still scrolls it). Only the label drags: a press on the eye or the
  // delete control is always a click, even when the pointer wobbles past the threshold.
  const sensors = useSensors(
    useSensor(ClickSafeMouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(ClickSafeTouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } }),
  )
  // The click that ends a drag must not also select the dropped tab.
  const dragging = useRef(false)

  function disarm() {
    window.clearTimeout(confirmTimer.current)
    setConfirmId(null)
  }
  /** hovering: armed by a mouse over the tab, so leaving the tab disarms (no timer). */
  function arm(id: string, hovering: boolean) {
    window.clearTimeout(confirmTimer.current)
    setConfirmId(id)
    armedAt.current = performance.now()
    if (!hovering) confirmTimer.current = window.setTimeout(() => setConfirmId(null), CONFIRM_MS)
  }
  useEffect(() => {
    if (!confirmId) return
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return
      window.clearTimeout(confirmTimer.current)
      setConfirmId(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [confirmId])
  useEffect(() => () => window.clearTimeout(confirmTimer.current), [])

  function onDragEnd({ active, over }: DragEndEvent) {
    setTimeout(() => { dragging.current = false }, 0)
    if (!over || active.id === over.id) return
    const from = tabs.findIndex((t) => t.id === active.id)
    const to = tabs.findIndex((t) => t.id === over.id)
    if (from < 0 || to < 0) return
    onMove(String(active.id), String(over.id), from < to ? 'after' : 'before')
  }

  function openMenu(e: MouseEvent, id: string) {
    if (!canEdit) return
    e.preventDefault()
    disarm()
    setMenu({ id, anchor: new DOMRect(e.clientX, e.clientY, 0, 0) })
  }

  return (
    <div className={`doc-tabs${tabs.length ? '' : ' doc-tabs-empty'}`}>
      <DndContext sensors={sensors} collisionDetection={closestCenter}
        onDragStart={() => { dragging.current = true; disarm() }}
        onDragEnd={onDragEnd}
        onDragCancel={() => { setTimeout(() => { dragging.current = false }, 0) }}>
      <SortableContext items={tabs.map((t) => t.id)} strategy={horizontalListSortingStrategy}>
      <div className="doc-tabs-list" role="tablist" aria-label="Document tabs">
        {tabs.map((tab) => {
          const active = tab.id === activeId
          const renaming = canEdit && tab.id === renamingId
          const confirming = deletable && tab.id === confirmId
          const vis = asVisibility(tab.visibleTo)
          const restricted = vis !== 'all'
          return (
            <SortableTab key={tab.id} id={tab.id} disabled={!canEdit || renaming || confirming || tabs.length < 2}
              onContextMenu={(e) => openMenu(e, tab.id)}
              onMouseEnter={() => { if (confirming) window.clearTimeout(confirmTimer.current) }}
              onMouseLeave={() => { if (confirming) disarm() }}
              className={`doc-tab${active ? ' active' : ''}${confirming ? ' confirming' : ''}${restricted ? ' restricted' : ''}`}>
              {renaming ? (
                <RenameInput tab={tab} onDone={(title) => onRename(tab.id, title)} />
              ) : (
                <button type="button" role="tab" aria-selected={active} className="doc-tab-btn"
                  title={canEdit ? `${tab.title} — double-click to rename, drag to move, right-click for options` : tab.title}
                  onClick={() => { if (dragging.current) return; disarm(); onSelect(tab.id) }}
                  onDoubleClick={() => { if (canEdit) onStartRename(tab.id) }}>
                  {tab.title}
                </button>
              )}
              {!renaming && (canEdit ? (
                <button type="button" className="doc-tab-eye" data-no-drag aria-pressed={restricted}
                  aria-label={restricted ? `Show tab ${tab.title} to players` : `Hide tab ${tab.title} from players`}
                  title={restricted
                    ? `${VISIBILITY_HINTS[vis]} — click to show to everyone (right-click for more)`
                    : 'Players see this tab — click to hide it from them (right-click for more)'}
                  onClick={() => onSetVisibility(tab.id, restricted ? 'all' : 'editors')}>
                  {restricted ? <EyeOffGlyph size={13} /> : <EyeGlyph size={13} />}
                </button>
              ) : restricted && (
                <span className="doc-tab-eye static" title={VISIBILITY_HINTS[vis]}><EyeOffGlyph size={13} /></span>
              ))}
              {deletable && !renaming && (
                // One button in both states, so an armed delete keeps focus and its place:
                // a second click on the same spot confirms.
                <button type="button" data-no-drag className={`doc-tab-close${confirming ? ' confirming' : ''}`}
                  aria-label={confirming ? `Confirm deleting tab ${tab.title}` : `Delete tab ${tab.title}`}
                  title={confirming ? 'Click again to delete this tab (Esc to keep it)' : 'Delete tab'}
                  onBlur={() => { if (confirming) disarm() }}
                  onClick={(e) => {
                    if (!confirming) {
                      arm(tab.id, (e.nativeEvent as PointerEvent).pointerType === 'mouse')
                    } else if (performance.now() - armedAt.current >= DOUBLE_CLICK_MS) {
                      disarm()
                      onDelete(tab.id)
                    }
                  }}>
                  {confirming ? 'Delete?' : <TrashGlyph size={13} />}
                </button>
              )}
            </SortableTab>
          )
        })}
      </div>
      </SortableContext>
      </DndContext>
      {canEdit && (
        <button type="button" className="doc-tab-add" title="Add tab" aria-label="Add tab"
          onClick={(e) => onAdd(e.currentTarget.getBoundingClientRect())}>
          {tabs.length ? '+' : '+ Add tab'}
        </button>
      )}
      {menu && menuTab && (
        <Popover anchor={menu.anchor} onClose={() => setMenu(null)} width={230}>
          <button className="popover-item" role="menuitem"
            onClick={() => { setMenu(null); onStartRename(menuTab.id) }}>
            <span>✎</span><span>Rename</span>
          </button>
          {menuTab.map && onOpenMap && (
            <button className="popover-item" role="menuitem"
              onClick={() => { setMenu(null); onOpenMap(menuTab.id) }}>
              <span aria-hidden>🗺</span><span>Open map page</span>
            </button>
          )}
          {tabs.length > 1 && (
            <>
              <button className="popover-item" role="menuitem" disabled={menuIndex <= 0}
                onClick={() => { setMenu(null); onMove(menuTab.id, tabs[menuIndex - 1].id, 'before') }}>
                <span aria-hidden>←</span><span>Move left</span>
              </button>
              <button className="popover-item" role="menuitem" disabled={menuIndex >= tabs.length - 1}
                onClick={() => { setMenu(null); onMove(menuTab.id, tabs[menuIndex + 1].id, 'after') }}>
                <span aria-hidden>→</span><span>Move right</span>
              </button>
            </>
          )}
          <div className="popover-sep" role="separator" />
          <div className="popover-heading">Visible to</div>
          {VISIBILITIES.filter((v) => v !== 'owners' || canOwnerOnly || menuTab.visibleTo === 'owners').map((v) => {
            const checked = asVisibility(menuTab.visibleTo) === v
            return (
              <button key={v} className="popover-item" role="menuitemradio" aria-checked={checked}
                onClick={() => { setMenu(null); if (!checked) onSetVisibility(menuTab.id, v) }}>
                <span>{v === 'all' ? <EyeGlyph /> : <EyeOffGlyph />}</span>
                <span className="popover-item-label">
                  {VISIBILITY_LABELS[v]}
                  <small>{VISIBILITY_HINTS[v]}</small>
                </span>
                {checked && <span className="popover-check" aria-hidden>✓</span>}
              </button>
            )
          })}
          {deletable && (
            <>
              <div className="popover-sep" role="separator" />
              <button className="popover-item danger" role="menuitem"
                onClick={() => { setMenu(null); arm(menuTab.id, false) }}>
                <span>🗑</span><span>Delete tab</span>
              </button>
            </>
          )}
        </Popover>
      )}
    </div>
  )
}
