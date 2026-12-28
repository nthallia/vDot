import { create } from "zustand";

export type DialogType = "alert" | "confirm" | "prompt";

interface DialogState {
  isOpen: boolean;
  type: DialogType;
  title: string;
  message: string;
  defaultValue?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: "info" | "warning" | "danger" | "success";
  resolve: ((value: boolean | string | null) => void) | null;
}

interface DialogStore extends DialogState {
  showAlert: (message: string, options?: { title?: string; variant?: DialogState["variant"] }) => Promise<void>;
  showConfirm: (message: string, options?: { title?: string; variant?: DialogState["variant"]; confirmLabel?: string; cancelLabel?: string }) => Promise<boolean>;
  showPrompt: (message: string, options?: { title?: string; defaultValue?: string }) => Promise<string | null>;
  closeDialog: (result: boolean | string | null) => void;
}

export const useDialogStore = create<DialogStore>((set, get) => ({
  isOpen: false,
  type: "alert",
  title: "",
  message: "",
  defaultValue: undefined,
  confirmLabel: undefined,
  cancelLabel: undefined,
  variant: "info",
  resolve: null,

  showAlert: (message, options = {}) => {
    return new Promise<void>((resolve) => {
      set({
        isOpen: true,
        type: "alert",
        title: options.title || "Notice",
        message,
        variant: options.variant || "info",
        confirmLabel: "OK",
        resolve: () => resolve(),
      });
    });
  },

  showConfirm: (message, options = {}) => {
    return new Promise<boolean>((resolve) => {
      set({
        isOpen: true,
        type: "confirm",
        title: options.title || "Confirm",
        message,
        variant: options.variant || "warning",
        confirmLabel: options.confirmLabel || "Confirm",
        cancelLabel: options.cancelLabel || "Cancel",
        resolve: (value) => resolve(value as boolean),
      });
    });
  },

  showPrompt: (message, options = {}) => {
    return new Promise<string | null>((resolve) => {
      set({
        isOpen: true,
        type: "prompt",
        title: options.title || "Input",
        message,
        defaultValue: options.defaultValue || "",
        confirmLabel: "OK",
        cancelLabel: "Cancel",
        variant: "info",
        resolve: (value) => resolve(value as string | null),
      });
    });
  },

  closeDialog: (result) => {
    const { resolve } = get();
    if (resolve) resolve(result);
    set({
      isOpen: false,
      resolve: null,
    });
  },
}));
