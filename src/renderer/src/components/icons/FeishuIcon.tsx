import feishuLogo from '@/assets/connector-brands/feishu.svg'

export function FeishuIcon({ className }: { className?: string }): React.JSX.Element {
  return <img src={feishuLogo} alt="" draggable={false} className={className} />
}
