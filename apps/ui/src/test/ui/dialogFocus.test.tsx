import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { describe, expect, it } from "vitest";
import { Menu, MenuItem } from "../../components/Menu";
import { useDialogFocus, useTabTrap } from "../../hooks/useDismiss";

// covers: app.menus

/**
 * The modals made of plain elements (New wallet, Add an identity, the chat's hold and services dialogs, the camera, the
 * attachment sheet…) keep Tab inside them: it used to walk out to the chat list and the page behind the backdrop.
 */
function Modal({ name, onClose, children }: { name: string; onClose: () => void; children?: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useDialogFocus(ref, onClose);
  return (
    <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={name}>
      <button type="button">{name} first</button>
      <button type="button" disabled>{name} off</button>
      <input aria-label={`${name} field`} />
      <button type="button">{name} last</button>
      {children}
    </div>
  );
}

function Page() {
  const [open, setOpen] = useState(false);
  const [inner, setInner] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Open</button>
      <button type="button">Behind</button>
      {open && <Modal name="Outer" onClose={() => setOpen(false)}>
        <button type="button" onClick={() => setInner(true)}>Open inner</button>
      </Modal>}
      {inner && <Modal name="Inner" onClose={() => setInner(false)} />}
    </>
  );
}

describe("a modal made of plain elements", () => {
  it("keeps Tab and Shift+Tab going round its own controls, skipping disabled ones", async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.getByRole("dialog", { name: "Outer" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Outer first" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("textbox", { name: "Outer field" })).toHaveFocus();
    await user.tab();
    await user.tab();
    expect(screen.getByRole("button", { name: "Open inner" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Outer first" })).toHaveFocus();
    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: "Open inner" })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Behind" })).not.toHaveFocus();
  });

  it("the newest of two keeps Tab, and Escape closes it first, then the one under it", async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    await user.click(screen.getByRole("button", { name: "Open inner" }));
    expect(screen.getByRole("dialog", { name: "Inner" })).toHaveFocus();
    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: "Inner last" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Inner first" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Inner" })).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Outer" })).toBeInTheDocument();
  });

  it("gives the focus back to what opened it on Escape, also when a field in it takes the focus as it opens", async () => {
    function Field({ onClose }: { onClose: () => void }) {
      const ref = useRef<HTMLDivElement>(null);
      useDialogFocus(ref, onClose);
      return <div ref={ref} tabIndex={-1} role="dialog" aria-label="Field"><input aria-label="Link" autoFocus /></div>;
    }
    function Opener() {
      const [open, setOpen] = useState(false);
      return <><button type="button" onClick={() => setOpen(true)}>Add</button>{open && <Field onClose={() => setOpen(false)} />}</>;
    }
    const user = userEvent.setup();
    render(<Opener />);
    screen.getByRole("button", { name: "Add" }).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("textbox", { name: "Link" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Field" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add" })).toHaveFocus();
  });

  it("opened from a menu's row, gives the focus back to the menu's button: the row is gone by then", async () => {
    function Options() {
      const [menu, setMenu] = useState(false), [panel, setPanel] = useState(false);
      const anchor = useRef<HTMLDivElement>(null);
      return <>
        <div ref={anchor}>
          <button type="button" aria-expanded={menu} onClick={() => setMenu(!menu)}>Options</button>
          <Menu testId="options-menu" open={menu} onClose={() => setMenu(false)} anchorRef={anchor} focusFirst>
            <MenuItem onClick={() => { setMenu(false); setPanel(true); }}>Identities</MenuItem>
          </Menu>
        </div>
        {panel && <Modal name="Identities" onClose={() => setPanel(false)} />}
      </>;
    }
    const user = userEvent.setup();
    render(<Options />);
    screen.getByRole("button", { name: "Options" }).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Identities" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog", { name: "Identities" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Identities" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Options" })).toHaveFocus();
  });

  // What the Linux Desktop's WebKitGTK hands the page for a real Shift+Tab (GTK's ISO_Left_Tab): no key name, the Tab key.
  const shiftTabOnLinux = { key: "Unidentified", code: "Tab", keyCode: 9, shiftKey: true };

  it("keeps a Shift+Tab that comes without a key name (the Linux Desktop's) inside, from its first control", async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    await user.tab();
    const first = screen.getByRole("button", { name: "Outer first" });
    expect(first).toHaveFocus();
    expect(fireEvent.keyDown(first, shiftTabOnLinux)).toBe(false);
    expect(screen.getByRole("button", { name: "Open inner" })).toHaveFocus();
  });

  it("a Tab trap alone keeps that Shift+Tab inside too", () => {
    function Trapped() {
      const ref = useRef<HTMLDivElement>(null);
      useTabTrap(ref);
      return <div ref={ref}><button type="button">Trap first</button><button type="button">Trap last</button></div>;
    }
    render(<><button type="button">Behind</button><Trapped /></>);
    const first = screen.getByRole("button", { name: "Trap first" });
    first.focus();
    expect(fireEvent.keyDown(first, shiftTabOnLinux)).toBe(false);
    expect(screen.getByRole("button", { name: "Trap last" })).toHaveFocus();
  });

  it("a Tab trap yields Tab and Shift+Tab while a modal <dialog> is open over it", () => {
    function TrappedWithDialog() {
      const ref = useRef<HTMLDivElement>(null);
      useTabTrap(ref);
      return (
        <>
          <div ref={ref}><button type="button">Trap first</button><button type="button">Trap last</button></div>
          <dialog open aria-label="Lock"><button type="button">Unlock</button></dialog>
        </>
      );
    }
    render(<TrappedWithDialog />);
    document.body.focus();
    expect(fireEvent.keyDown(document.body, { key: "Tab", code: "Tab" })).toBe(true);
    expect(document.activeElement).toBe(document.body);
    expect(fireEvent.keyDown(document.body, shiftTabOnLinux)).toBe(true);
    expect(document.activeElement).toBe(document.body);
  });

  it("a side pane (beside) neither blocks an open modal's Escape and Tab trap, hijacks F6, steals focus on mount, nor blocks a menu's outside dismiss", async () => {
    function SidePane({ onClose }: { onClose: () => void }) {
      const ref = useRef<HTMLDivElement>(null);
      useDialogFocus(ref, onClose, undefined, undefined, () => true);
      return <div ref={ref} tabIndex={-1} role="complementary" aria-label="Identities"><button type="button">Pane action</button></div>;
    }
    function Harness() {
      const [modal, setModal] = useState(true);
      const [pane, setPane] = useState(false);
      const [menu, setMenu] = useState(false);
      const anchor = useRef<HTMLDivElement>(null);
      return (
        <>
          <div ref={anchor}>
            <button type="button" onClick={() => setMenu((v) => !v)}>Menu</button>
            <Menu testId="chat-menu" open={menu} onClose={() => setMenu(false)} anchorRef={anchor}>
              <MenuItem onClick={() => setMenu(false)}>Mute</MenuItem>
            </Menu>
          </div>
          <button type="button" onClick={() => setPane(true)}>Show pane</button>
          {modal && <Modal name="Call" onClose={() => setModal(false)}>
            <button type="button" onClick={() => setPane(true)}>Mount pane</button>
          </Modal>}
          {pane && <SidePane onClose={() => setPane(false)} />}
        </>
      );
    }
    const user = userEvent.setup();
    render(<Harness />);
    const mountBtn = screen.getByRole("button", { name: "Mount pane" });
    mountBtn.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("complementary", { name: "Identities" })).toBeInTheDocument();
    // Mounting a side pane behind an open modal keeps focus inside the modal, keeps Tab trapped, blocks F6, and keeps Escape closing the modal.
    expect(mountBtn).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Call first" })).toHaveFocus();
    expect(fireEvent.keyDown(document.activeElement!, { key: "F6" })).toBe(true);
    expect(screen.getByRole("button", { name: "Call first" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Call" })).not.toBeInTheDocument();
    expect(screen.getByRole("complementary", { name: "Identities" })).toBeInTheDocument();

    // A menu opened before a side pane mounts still dismisses on Escape.
    const HarnessMenuThenPane = () => {
      const [menu, setMenu] = useState(true);
      const [pane, setPane] = useState(false);
      const anchor = useRef<HTMLDivElement>(null);
      return (
        <>
          <div ref={anchor}>
            <button type="button">Options</button>
            <Menu testId="before-pane-menu" open={menu} onClose={() => setMenu(false)} anchorRef={anchor}>
              <MenuItem onClick={() => setPane(true)}>Open side</MenuItem>
            </Menu>
          </div>
          {pane && <SidePane onClose={() => setPane(false)} />}
        </>
      );
    };
    const second = render(<HarnessMenuThenPane />);
    await user.click(withinScope(second.container, "Open side"));
    expect(second.getByTestId("before-pane-menu")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(second.queryByTestId("before-pane-menu")).not.toBeInTheDocument();
  });
});

function withinScope(root: HTMLElement, name: string) {
  return [...root.querySelectorAll("button")].find((b) => b.textContent === name)!;
}
