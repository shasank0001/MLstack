import { useRef, useState } from 'react';
import { Menu } from '@base-ui/react/menu';
import { ChevronDown, Code2 } from 'lucide-react';
import { getDesktopBridge } from '../notifications.js';
import type { DesktopEditorInfo } from '../types.js';

export interface OpenInIdeButtonProps {
  projectRoot: string | null | undefined;
  editors: DesktopEditorInfo[];
  onError?: (message: string) => void;
}

/**
 * Desktop-only "Open in IDE" button/menu backed by `window.mlstackDesktop.openInEditor`.
 * Renders nothing in browser (`mlctl ui`) mode or when no supported editors are detected.
 */
export function OpenInIdeButton({ projectRoot, editors, onError }: OpenInIdeButtonProps) {
  const [open, setOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  const bridge = getDesktopBridge();
  const available = editors.filter(editor => editor.available);

  if (!bridge?.openInEditor || !projectRoot || available.length === 0) {
    return null;
  }

  const launch = async (editor: DesktopEditorInfo) => {
    if (busyId) return;
    setOpen(false);
    setBusyId(editor.id);
    try {
      const result = await bridge.openInEditor!({ editorId: editor.id, path: projectRoot });
      if (!result.ok) {
        onError?.(result.error ?? `Failed to open project in ${editor.label}.`);
      }
    } catch (error) {
      onError?.(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  };

  if (available.length === 1) {
    const editor = available[0]!;
    return (
      <button
        type="button"
        className="ide-trigger"
        disabled={busyId !== null}
        title={`Open ${projectRoot} in ${editor.label}`}
        onClick={() => void launch(editor)}
      >
        <Code2 size={14} aria-hidden="true" />
        <span>{busyId ? 'Opening…' : `Open in ${editor.label}`}</span>
      </button>
    );
  }

  return (
    <div ref={wrapRef} className="ide-menu-wrap">
      <Menu.Root open={open} onOpenChange={setOpen}>
        <Menu.Trigger
          className="ide-trigger"
          disabled={busyId !== null}
          aria-label="Open project in IDE"
        >
          <Code2 size={14} aria-hidden="true" />
          <span>{busyId ? 'Opening…' : 'Open in IDE'}</span>
          <ChevronDown size={13} aria-hidden="true" />
        </Menu.Trigger>
        <Menu.Portal container={wrapRef}>
          <Menu.Positioner align="end" sideOffset={4} className="ide-menu-positioner">
            <Menu.Popup aria-label="Open project in IDE" className="ide-menu">
              {available.map(editor => (
                <Menu.Item
                  key={editor.id}
                  className="ide-menu-item"
                  onClick={() => void launch(editor)}
                >
                  <span>{editor.label}</span>
                  <small>{editor.executable}</small>
                </Menu.Item>
              ))}
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
    </div>
  );
}
