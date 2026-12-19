import React from 'react';
import { Collapsible } from '@base-ui/react/collapsible';
import { ChevronRight } from 'lucide-react';

export interface DisclosureProps {
  label: React.ReactNode;
  defaultOpen?: boolean;
  className?: string;
  triggerClassName?: string;
  panelClassName?: string;
  children: React.ReactNode;
}

export const Disclosure: React.FC<DisclosureProps> = ({
  label,
  defaultOpen = false,
  className = 'activity-disclosure',
  triggerClassName = 'activity-trigger',
  panelClassName = 'activity-panel',
  children,
}) => (
  <Collapsible.Root defaultOpen={defaultOpen} className={className}>
    <Collapsible.Trigger className={triggerClassName}>
      <ChevronRight size={14} className="activity-chevron" aria-hidden="true" />
      <span>{label}</span>
    </Collapsible.Trigger>
    <Collapsible.Panel keepMounted className={panelClassName}>
      {children}
    </Collapsible.Panel>
  </Collapsible.Root>
);
