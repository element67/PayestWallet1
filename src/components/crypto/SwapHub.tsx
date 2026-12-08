import { TradeScreen } from '../trade/TradeScreen'
import { PoweredBy } from './PoweredBy'

/** The Swap screen: unified trade swap card and a quiet "Powered by" row. */
export function SwapHub({ onDone }: { onDone: () => void }) {
  return (
    <div className="space-y-3">
      <TradeScreen kind="swap" onDone={onDone} />
      <PoweredBy kind="swap" />
    </div>
  )
}
