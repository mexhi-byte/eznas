import { createContext, useContext } from "react";

/**
 * Whether the signed-in account may change things.
 *
 * A viewer's writes are refused by the server whatever the page shows; this is
 * so the page does not offer a button whose only outcome is that refusal. The
 * default is true so a page rendered outside the provider (a test, a story)
 * behaves as it always did.
 */
export const AdminContext = createContext(true);

export const useIsAdmin = (): boolean => useContext(AdminContext);
