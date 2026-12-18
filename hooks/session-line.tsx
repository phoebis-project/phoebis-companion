import type { EngineInterface, On } from 'claude-code'
import { redraw, refreshSession, sessionView } from './session'
import { cellsOf, chipsOf, fit, PANE_COLUMNS, paneLines, titleOf, topicOf } from './session-rules'
import type { Chip, Topic } from './session-rules'

const PANE = 'session-line'

const TOPICS: Record<Chip['key'], Topic> = {
  cache: 'cache',
  cold: 'cache',
  companion: 'all',
  hold: 'all',
  more: 'all',
  runway: 'runway',
  slow: 'all',
}

// A surface that gives no width sets no limit. Compared with a width that is no number, each row would read as too
// wide, so the band would drop each mark and the cold chip, and the dialog would show its labels alone.
function columnsOf(bodyColumns: number): number {
  return Number.isFinite(bodyColumns) ? bodyColumns : Infinity
}

// A press hands `$` to this function, and the loader takes `$` only for a function at the top of its file.
async function open($: EngineInterface, topic: Topic): Promise<void> {
  const now = await $.clock.now()
  refreshSession($, now)
  const view = sessionView()
  if (view === undefined) return
  await $.ui.open({ id: PANE, title: titleOf(topic), focus: true, closeOnEscape: true,
    rows: paneLines(view, topic, now + view.offset).length, columns: PANE_COLUMNS })
  // A second open retitles a pane that stands, and the client is not known to draw it again then, so the pane could
  // keep the sections of its earlier title until the countdown's next redraw.
  redraw($)
}

/**
 * Draws the session line in the band above the prompt while the mod keeps a read with a pin, and the dialog that a
 * press on one of its chips opens.
 */
export function installSessionLine(on: On): void {
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const view = sessionView()
    if (e.props.hasSurvey || view === undefined) return next(e)
    const now = (await $.clock.now()) + view.offset
    const chips = fit(chipsOf(view.facts, view.at, now, view.mark), columnsOf(e.props.bodyColumns))
    const { Box, Button, Text } = $.ui.resolve(e)
    return (
      <Box>
        {chips.flatMap((chip) => {
          const button = (
            <Button key={chip.key} plain onPress={() => open($, TOPICS[chip.key])}>
              <Text color={chip.color} dimColor={chip.dim}>{chip.text}</Text>
            </Button>
          )
          return chip.sep === '' ? [button] : [<Text dimColor>{chip.sep}</Text>, button]
        })}
      </Box>
    )
  })

  // The pane draws the topic that its title names, so a pane that outlives a load of the module keeps its sections.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    const view = sessionView()
    if (view === undefined) return next(e)
    const now = (await $.clock.now()) + view.offset
    const { Box, Button, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {paneLines(view, topicOf(e.props.title), now).map((line) => {
          switch (line.kind) {
            case 'blank':
              return <Text> </Text>
            case 'button':
              return <Button key="all" label="All detail" onPress={() => open($, 'all')} />
            case 'note':
              return line.mark === undefined
                ? <Text dimColor>{line.text}</Text>
                : (
                  <Box>
                    <Text dimColor>{line.text}</Text>
                    <Text dimColor>{line.mark.sep}</Text>
                    <Text color={line.mark.color}>{line.mark.text}</Text>
                  </Box>
                )
            case 'title':
              return <Text bold>{line.text}</Text>
            case 'row': {
              const cells = cellsOf(line.row, columnsOf(e.props.bodyColumns))
              return (
                <Box>
                  <Text dimColor>{cells.label}</Text>
                  <Text color={line.row.color}>{cells.value}</Text>
                  <Text dimColor>{cells.note}</Text>
                </Box>
              )
            }
          }
        })}
      </Box>
    )
  })
}
