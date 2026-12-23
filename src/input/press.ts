export function bindPress(button: HTMLButtonElement, change: (pressed: boolean) => void): void {
  let pointer: number | null = null;
  button.addEventListener('pointerdown', event => {
    if (pointer !== null || event.button !== 0) return;
    event.preventDefault();
    pointer = event.pointerId;
    button.setPointerCapture(pointer);
    change(true);
  });
  const end = (event: PointerEvent) => {
    if (event.pointerId !== pointer) return;
    pointer = null;
    change(false);
  };
  button.addEventListener('pointerup', end);
  button.addEventListener('pointercancel', end);
  button.addEventListener('lostpointercapture', end);
}
