import type { Activators, SensorInstance, SensorProps } from "@dnd-kit/core";
import type { SyntheticEvent } from "react";

import { isPressMove } from "~/lib/pressPointer";

interface Coordinates {
  readonly x: number;
  readonly y: number;
}

export interface TabPointerSensorOptions {
  /** Horizontal distance (px) that starts a tab drag. */
  readonly horizontalDistance: number;
  /** Vertical distance (px) that starts a cross-pane / edge-split drag. */
  readonly verticalDistance: number;
  /** Hold duration (ms) before touch drag activates, protecting horizontal tab scrolling. */
  readonly touchDelayMs?: number;
  /** Movement tolerance (px) while waiting for touch activation. */
  readonly touchTolerancePx?: number;
  /** Registers an explicit cancel callback so unmounting mid-press/mid-drag cleans up global listeners. */
  readonly onSensorLifecycle?: (cancel: (() => void) | null) => void;
  /** Receives raw viewport pointer coordinates (unadjusted by dnd-kit scroll compensation). */
  readonly onPointerCoordinates?: (coordinates: Coordinates | null) => void;
}

const DEFAULT_TOUCH_DELAY_MS = 200;
const DEFAULT_TOUCH_TOLERANCE_PX = 8;
const CLICK_SUPPRESSION_CLEANUP_MS = 50;

function preventDefault(event: Event): void {
  event.preventDefault();
}

function stopPropagation(event: Event): void {
  event.stopPropagation();
}

function ownerDocumentOf(target: EventTarget | null): Document {
  if (target instanceof Node && target.ownerDocument) {
    return target.ownerDocument;
  }
  return document;
}

/**
 * Custom pointer sensor for right-panel tabs:
 * - Mouse/pen activates on either horizontal drag (`|dx| > horizontalDistance`) OR deliberate
 *   vertical drag out of the tab bar (`|dy| > verticalDistance`), leaving casual click drift
 *   (e.g. 10-16px downward toward file content) completely unactivated with no 50ms click swallow.
 * - Touch requires a brief hold within `touchTolerancePx` so native horizontal tab-strip scrolling
 *   is never hijacked.
 * - Strictly tracks the initiating pointer (`pointerId` + WSLg `isPressMove` support), cancels on
 *   window blur/visibilitychange/resize/Escape, and supports explicit unmount cancellation.
 */
export class TabPointerSensor implements SensorInstance {
  public autoScrollEnabled = true;

  private readonly props: SensorProps<TabPointerSensorOptions>;
  private readonly doc: Document;
  private readonly win: Window;
  private readonly initialCoordinates: Coordinates;
  private readonly pointerId: number;
  private readonly pointerType: string;
  private readonly isTouch: boolean;
  private activated = false;
  private finished = false;
  private touchTimer: ReturnType<typeof setTimeout> | null = null;
  private clickCleanupTimer: ReturnType<typeof setTimeout> | null = null;

  public static activators: Activators<TabPointerSensorOptions> = [
    {
      eventName: "onPointerDown",
      handler: (event: SyntheticEvent<Element, PointerEvent>) => {
        const nativeEvent = event.nativeEvent;
        if (!nativeEvent.isPrimary || nativeEvent.button !== 0) {
          return false;
        }
        return true;
      },
    },
  ];

  constructor(props: SensorProps<TabPointerSensorOptions>) {
    this.props = props;
    const pointerEvent = props.event as PointerEvent;
    this.doc = ownerDocumentOf(pointerEvent.target);
    this.win = this.doc.defaultView ?? window;
    this.initialCoordinates = {
      x: pointerEvent.clientX,
      y: pointerEvent.clientY,
    };
    this.pointerId = pointerEvent.pointerId;
    this.pointerType = pointerEvent.pointerType;
    this.isTouch = pointerEvent.pointerType === "touch";
    this.attach();
  }

  private attach(): void {
    this.doc.addEventListener("pointermove", this.handleMove, { passive: false });
    this.doc.addEventListener("pointerup", this.handlePointerUp);
    this.doc.addEventListener("pointercancel", this.handlePointerCancel);
    this.doc.addEventListener("keydown", this.handleKeyDown);
    this.win.addEventListener("blur", this.handleCancel);
    this.win.addEventListener("resize", this.handleCancel);
    this.win.addEventListener("visibilitychange", this.handleCancel);
    this.win.addEventListener("dragstart", preventDefault);
    this.win.addEventListener("contextmenu", preventDefault);
    this.props.options.onSensorLifecycle?.(this.cancelImmediately);

    const {
      horizontalDistance,
      touchDelayMs = DEFAULT_TOUCH_DELAY_MS,
      touchTolerancePx = DEFAULT_TOUCH_TOLERANCE_PX,
    } = this.props.options;
    if (this.isTouch) {
      this.touchTimer = setTimeout(() => {
        this.touchTimer = null;
        this.handleStart();
      }, touchDelayMs);
      this.props.onPending(
        this.props.active,
        { delay: touchDelayMs, tolerance: touchTolerancePx },
        this.initialCoordinates,
      );
      return;
    }

    this.props.onPending(
      this.props.active,
      { distance: { x: horizontalDistance } },
      this.initialCoordinates,
    );
  }

  private detach(immediateClickCleanup = false): void {
    if (this.touchTimer !== null) {
      clearTimeout(this.touchTimer);
      this.touchTimer = null;
    }
    this.doc.removeEventListener("pointermove", this.handleMove);
    this.doc.removeEventListener("pointerup", this.handlePointerUp);
    this.doc.removeEventListener("pointercancel", this.handlePointerCancel);
    this.doc.removeEventListener("keydown", this.handleKeyDown);
    this.win.removeEventListener("blur", this.handleCancel);
    this.win.removeEventListener("resize", this.handleCancel);
    this.win.removeEventListener("visibilitychange", this.handleCancel);
    this.win.removeEventListener("dragstart", preventDefault);
    this.win.removeEventListener("contextmenu", preventDefault);
    this.props.options.onSensorLifecycle?.(null);
    this.props.options.onPointerCoordinates?.(null);

    if (immediateClickCleanup) {
      if (this.clickCleanupTimer !== null) {
        clearTimeout(this.clickCleanupTimer);
        this.clickCleanupTimer = null;
      }
      this.doc.removeEventListener("click", stopPropagation, true);
      this.doc.removeEventListener("selectionchange", this.clearSelection);
      return;
    }

    if (this.activated) {
      this.clickCleanupTimer = setTimeout(() => {
        this.clickCleanupTimer = null;
        this.doc.removeEventListener("click", stopPropagation, true);
        this.doc.removeEventListener("selectionchange", this.clearSelection);
      }, CLICK_SUPPRESSION_CLEANUP_MS);
    }
  }

  private readonly clearSelection = (): void => {
    this.doc.getSelection()?.removeAllRanges();
  };

  private handleStart(): void {
    if (this.finished || this.activated) return;
    this.activated = true;
    this.doc.addEventListener("click", stopPropagation, { capture: true });
    this.clearSelection();
    this.doc.addEventListener("selectionchange", this.clearSelection);
    this.props.options.onPointerCoordinates?.(this.initialCoordinates);
    this.props.onStart(this.initialCoordinates);
  }

  private readonly handleMove = (event: PointerEvent): void => {
    if (this.finished) return;
    if (!isPressMove({ pointerId: this.pointerId, pointerType: this.pointerType }, event)) {
      return;
    }
    const coordinates: Coordinates = { x: event.clientX, y: event.clientY };
    const delta: Coordinates = {
      x: coordinates.x - this.initialCoordinates.x,
      y: coordinates.y - this.initialCoordinates.y,
    };

    if (!this.activated) {
      if (this.isTouch) {
        const tolerance = this.props.options.touchTolerancePx ?? DEFAULT_TOUCH_TOLERANCE_PX;
        if (Math.hypot(delta.x, delta.y) > tolerance) {
          this.handleCancel();
        }
        return;
      }

      const { horizontalDistance, verticalDistance } = this.props.options;
      if (Math.abs(delta.x) > horizontalDistance || Math.abs(delta.y) > verticalDistance) {
        this.handleStart();
        if (event.cancelable) event.preventDefault();
        this.props.options.onPointerCoordinates?.(coordinates);
        this.props.onMove(coordinates);
        return;
      }
      return;
    }

    if (event.cancelable) event.preventDefault();
    this.props.options.onPointerCoordinates?.(coordinates);
    this.props.onMove(coordinates);
  };

  private readonly handlePointerUp = (event: PointerEvent): void => {
    if (event.pointerId !== this.pointerId) return;
    if (this.finished) return;
    if (this.activated) {
      this.props.options.onPointerCoordinates?.({ x: event.clientX, y: event.clientY });
    }
    this.finished = true;
    this.detach();
    if (!this.activated) {
      this.props.onAbort(this.props.active);
    }
    this.props.onEnd();
  };

  private readonly handlePointerCancel = (event: PointerEvent): void => {
    if (event.pointerId !== this.pointerId) return;
    this.handleCancel();
  };

  private readonly handleCancel = (): void => {
    if (this.finished) return;
    this.finished = true;
    this.detach();
    if (!this.activated) {
      this.props.onAbort(this.props.active);
    }
    this.props.onCancel();
  };

  private readonly cancelImmediately = (): void => {
    if (this.finished) {
      this.detach(true);
      return;
    }
    this.finished = true;
    this.detach(true);
    if (!this.activated) {
      this.props.onAbort(this.props.active);
    }
    this.props.onCancel();
  };

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (event.code === "Escape") {
      this.handleCancel();
    }
  };
}
