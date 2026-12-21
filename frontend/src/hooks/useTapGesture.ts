import { useCallback, useRef } from 'react';

/**
 * Conserva exactamente el gesto de toque simple vs doble toque (280ms)
 * del prototipo agentx-gallery.html.
 */
export function useTapGesture(
  onSingleTap: (index: number) => void,
  onDoubleTap: (index: number) => void
) {
  const timerRef = useRef<number | null>(null);
  const lastIndexRef = useRef<number | null>(null);

  return useCallback(
    (index: number) => {
      if (lastIndexRef.current === index) {
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current);
          timerRef.current = null;
        }
        lastIndexRef.current = null;
        onDoubleTap(index);
        return;
      }
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      lastIndexRef.current = index;
      timerRef.current = window.setTimeout(() => {
        lastIndexRef.current = null;
        timerRef.current = null;
        onSingleTap(index);
      }, 280);
    },
    [onSingleTap, onDoubleTap]
  );
}
