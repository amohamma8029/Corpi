/*
 * Button, Badge, Textarea, and Select adapted from shadcn/ui (c1ead5c).
 * Copyright (c) 2023 shadcn
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { useRef, type ComponentProps } from "react";
import * as Select from "@radix-ui/react-select";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

function cn(...values: ClassValue[]) {
  return twMerge(clsx(values));
}

const buttonVariants = cva(
  "inline-flex cursor-pointer items-center justify-center gap-2 rounded-lg border text-sm font-semibold transition-colors disabled:cursor-default disabled:opacity-50",
  {
    variants: {
      variant: {
        primary: "border-accent bg-accent text-white hover:bg-accent-hover",
        secondary: "border-line bg-sheet text-ink hover:bg-hover",
        quiet: "border-transparent bg-transparent text-muted hover:bg-hover hover:text-ink",
      },
      size: {
        standard: "min-h-9 px-3 py-1.5",
        compact: "min-h-8 px-2.5 py-1 leading-5",
        icon: "size-8 shrink-0 p-0",
      },
    },
    defaultVariants: { variant: "secondary", size: "standard" },
  },
);

export function Button({
  variant, size, className, asChild, type = "button", ...props
}: ComponentProps<"button"> & VariantProps<typeof buttonVariants> & { asChild?: boolean }) {
  const Component = asChild ? Slot : "button";
  return <Component {...props} type={asChild ? undefined : type} data-ui="button"
    className={cn(buttonVariants({ variant, size }), className)} />;
}

export function PageTab({ page, cited, reference, className, title, ...props }:
  Omit<ComponentProps<"button">, "children" | "type"> & { page?: number; cited?: boolean; reference?: string; "aria-label": string }) {
  return <button {...props} type="button" data-ui="page-tab" className={cn("page-tab", className)} title={title ?? props["aria-label"]}
    data-page={page} data-cited={cited || undefined}>
    <span className="page-tab__face">{page === undefined ? "Unavailable" : <bdi dir="ltr">p.{page}</bdi>}</span>
    {reference ? <bdi className="page-tab__reference">{reference}</bdi> : null}
  </button>;
}
const badgeVariants = cva("inline-flex rounded-full border px-2 py-0.5 text-xs font-semibold",
  {
    variants: {
      tone: {
        neutral: "border-line bg-hover text-muted",
        warning: "border-warning-bg bg-warning-bg text-warning",
      },
    },
    defaultVariants: { tone: "neutral" },
  });

export function Badge({ tone, className, ...props }: ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
  return <span {...props} className={cn(badgeVariants({ tone }), className)} />;
}

export function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return <textarea {...props} data-ui="textarea" className={cn(
    "block w-full min-w-0 resize-none rounded-lg border border-transparent bg-sheet px-2 py-2 text-sm text-ink placeholder:text-muted",
    className,
  )} />;
}

export function Icon({ name }: { name: keyof typeof iconPaths }) {
  return <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
    <path d={iconPaths[name]} />
  </svg>;
}

const iconPaths = {
  library: "M3 4v16M7 4v16M11 4v16M14 5l4-1 4 15-4 1z",
  settings: "M10 3h4l.6 2.5 2 .9L19 5.2l2 3.6-2 1.7v3l2 1.7-2 3.6-2.4-1.2-2 .9L14 21h-4l-.6-2.5-2-.9L5 18.8l-2-3.6 2-1.7v-3L3 8.8l2-3.6 2.4 1.2 2-.9zM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
  bell: "M4 17h16c-2-3-2-5-2-7a6 6 0 0 0-12 0c0 2 0 4-2 7zm6 3q2 2 4 0",
  eye: "M2 12Q12-3 22 12Q12 27 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
  sort: "M3 5h12M3 10h9M3 15h6M18 6v14m-4-4 4 4 4-4",
  more: "M5 12h.1M12 12h.1M19 12h.1",
  check: "m5 12 4 4L19 6",
  chevron: "m7 10 5 5 5-5",
  previous: "m14 6-6 6 6 6",
  next: "m10 6 6 6-6 6",
  menu: "M4 7h16M4 12h16M4 17h10",
  book: "M5 4h11a2 2 0 0 1 2 2v14H7a3 3 0 0 1 0-6h11M5 4v11",
  read: "M12 7c-2-2-5-3-9-2v13c4-1 7 0 9 2 2-2 5-3 9-2V5c-4-1-7 0-9 2zm0 0v13",
  bookmark: "M6 4h12v16l-6-4-6 4z",
  note: "M4 2h10l6 6v14H4zM14 2v6h6M8 12h8M8 16h5",
  missing: "M4 3h10l6 6v12H4zM14 3v6h6M9 15h6",
  stopped: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v6m0 4v.2",
  chat: "M4 5h16v11H11l-5 4v-4H4zM8 9h8m-8 3h4",
  search: "M16 16l4 4m-2-9a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z",
  paperclip: "m20 11-8.5 8.5a5 5 0 0 1-7-7L14 3a3.5 3.5 0 0 1 5 5l-9.5 9.5a1.5 1.5 0 0 1-2-2l8-8",
  close: "m6 6 12 12M18 6 6 18",
  plus: "M12 5v14M5 12h14",
  minus: "M5 12h14",
};

const notebookCovers = [
  { color: "#244f88", ink: "#89b7d3", drawing: "M-3 37Q18 40 19 18T47 3M-3 42Q22 46 23 22T47 9M-3 48Q27 51 28 27T47 16M-3 54Q30 56 33 33T47 23" },
  { color: "#96573f", ink: "#eaba99", drawing: "m0 29 10-3 13 4 21-6m-44 14 10-3 13 4 21-6m-44 14 10-3 13 4 21-6" },
  { color: "#496a58", ink: "#9eb7a2", drawing: "m-3 39 35-35M-3 49 45 1M-3 59 45 11M7 59l38-38m-28 38 28-28" },
];

function NotebookCover({ id }: { id: string }) {
  const index = Array.from(id).reduce((sum, letter) => sum + letter.charCodeAt(0), id.length) % notebookCovers.length;
  const { color, ink, drawing } = notebookCovers[index];
  return <svg className="notebook-cover" viewBox="0 0 44 58" aria-hidden="true">
    <rect width="44" height="58" fill={color} />
    <path d={drawing} fill="none" stroke={ink} strokeWidth="1.6" />
  </svg>;
}

export function NotebookSelect({ items, value, onChange, disabled, onCreate }: {
  items: readonly { id: string; title: string }[];
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
  onCreate?: () => void;
}) {
  const creating = useRef(false);
  const current = items.find(item => item.id === value);
  const destinations = items.filter(item => item.id !== value);
  const option = (item: typeof items[number]) => <Select.Item key={item.id} value={item.id} className="notebook-option">
    <NotebookCover id={item.id} />
    <span>{item.id === value ? <small aria-hidden="true">Current notebook</small> : null}
      <Select.ItemText><span dir="auto">{item.title}</span></Select.ItemText></span>
    <Select.ItemIndicator asChild><span><Icon name="check" /></span></Select.ItemIndicator>
  </Select.Item>;
  return <Select.Root value={value} onValueChange={id => {
    if (id === "new-notebook" && onCreate) creating.current = true;
    else onChange(id);
  }} disabled={disabled || items.length === 0}>
    <Select.Trigger id="notebook-select" data-ui="select" data-notebook-id={value} aria-label="Open notebook"
      title={current?.title} className="notebook-switcher">
      {value ? <NotebookCover id={value} /> : <span className="notebook-switcher__mark"><Icon name="book" /></span>}
      <span className="notebook-switcher__text">
        <span dir="auto"><Select.Value placeholder={items.length ? "Choose a notebook" : "Notebooks"} /></span>
      </span>
      <Select.Icon asChild><span><Icon name="chevron" /></span></Select.Icon>
    </Select.Trigger>
    <Select.Portal>
      <Select.Content position="popper" align="start" sideOffset={12} className="notebook-options"
        onCloseAutoFocus={event => {
          if (!creating.current) return;
          event.preventDefault();
          creating.current = false;
          onCreate?.();
        }}>
        <Select.Viewport>
          {current && option(current)}
          {destinations.length ? <Select.Group>
            <Select.Label className="notebook-destinations">Switch to</Select.Label>
            {destinations.map(option)}
          </Select.Group> : null}
          {onCreate ? <Select.Item id="new-notebook-toggle" value="new-notebook" className="notebook-option">
            <Icon name="plus" /><Select.ItemText>New notebook</Select.ItemText>
          </Select.Item> : null}
        </Select.Viewport>
      </Select.Content>
    </Select.Portal>
  </Select.Root>;
}
