// The button under a long text that shows it whole or cut again (jhancarlosmj/conductor#44),
// shared by the conversation's comments and the reason a ticket waits for a decision.
import { Button, Row } from 'orca';

export function WholeButton({ whole, onPress }: { whole: boolean; onPress: () => void }) {
  return (
    <Row>
      <Button variant="ghost" onPress={onPress}>
        {whole ? 'Ver menos' : 'Ver entero'}
      </Button>
    </Row>
  );
}
