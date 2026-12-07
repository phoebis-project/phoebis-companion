import type { On } from 'claude-code'
import { sessionView } from './session'
import { chipsOf, fit } from './session-rules'

/** Draws the session line in the band above the prompt while the mod keeps a read with a pin. */
export function installSessionLine(on: On): void {
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const view = sessionView()
    if (e.props.hasSurvey || view === undefined) return next(e)
    const now = (await $.clock.now()) + view.offset
    const chips = fit(chipsOf(view.facts, view.at, now, view.mark), e.props.bodyColumns)
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box>
        {chips.flatMap((chip) => {
          const text = <Text color={chip.color} dimColor={chip.dim}>{chip.text}</Text>
          return chip.sep === '' ? [text] : [<Text dimColor>{chip.sep}</Text>, text]
        })}
      </Box>
    )
  })
}
