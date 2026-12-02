import { Checkbox } from '@heroui/react/checkbox';
import { Label } from '@heroui/react/label';
import { Radio } from '@heroui/react/radio';

type CardChoiceProps = {
  label: string;
  disabled?: boolean | undefined;
} & (
  | { value: string }
  | { name?: string; selected: boolean; onChange(selected: boolean): void }
);

export function CardChoice(props: CardChoiceProps) {
  const { label, disabled } = props;
  if ('value' in props) {
    return (
      <Radio value={props.value} isDisabled={disabled ?? false}>
        <Radio.Content>
          <Radio.Control>
            <Radio.Indicator />
          </Radio.Control>
          <Label>{label}</Label>
        </Radio.Content>
      </Radio>
    );
  }
  return (
    <Checkbox
      {...(props.name ? { name: props.name } : {})}
      isSelected={props.selected}
      isDisabled={disabled ?? false}
      onChange={props.onChange}
    >
      <Checkbox.Content>
        <Checkbox.Control>
          <Checkbox.Indicator />
        </Checkbox.Control>
        <Label>{label}</Label>
      </Checkbox.Content>
    </Checkbox>
  );
}
