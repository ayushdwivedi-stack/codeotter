// Blessed internals missing from its type package.
import "blessed";

declare module "blessed" {
  export const unicode: {
    charWidth(value: string | number, index?: number): number;
    chars: { all: RegExp };
  };
  export const helpers: { escape(text: string): string };

  interface BlessedProgram {
    _write(data: string | Buffer): unknown;
  }

  export type ThemeColor = string | number | ((element: { parent: { focused: boolean } }) => string | number);
  export interface ThemeStyle {
    fg?: ThemeColor;
    bg?: ThemeColor;
    bold?: boolean;
    border?: { fg?: ThemeColor; bg?: ThemeColor };
    label?: ThemeStyle;
    selected?: ThemeStyle;
    item?: ThemeStyle;
    scrollbar?: ThemeStyle;
    track?: ThemeStyle;
  }
  export namespace Widgets {
    interface BlessedElement {
      parseTags: boolean;
      wrap: boolean;
      readonly focused: boolean;
      _clines?: string[] & { rtof?: number[] };
    }
    interface ListElement {
      selected: number;
    }
  }

  export function list(options?: Omit<Widgets.ListOptions<Widgets.ListElementStyle>, "style"> & { style?: ThemeStyle }): Widgets.ListElement;
}
