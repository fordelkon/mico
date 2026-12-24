import * as React from 'react'

/** Lets ChatApproval tell ChatComposer when a pending approval card is visible in the dock. */
const ComposerApprovalContext = React.createContext<((active: boolean) => void) | null>(null)

export { ComposerApprovalContext }
