'use client';

import React from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useLocale } from '@/context/LocaleContext';
import { NavigationPending } from './NavigationPending';
import {
  IconPlanner,
  IconTasks,
  IconCalendar,
  IconLightbulb,
  IconSettings,
} from '@/components/common/Icons';

export function MobileNav() {
  const { t, locale } = useLocale();
  const pathname = usePathname();

  const navItems = [
    {
      id: 'planner',
      label: t('nav.planner'),
      href: `/old/${locale}/planner`,
      icon: IconPlanner,
      active: pathname.includes('/planner') || pathname === `/old/${locale}`,
    },
    {
      id: 'tasks',
      label: t('nav.tasks'),
      href: `/old/${locale}/tasks`,
      icon: IconTasks,
      active: pathname.includes('/tasks'),
    },
    {
      id: 'calendar',
      label: t('nav.calendar'),
      href: `/old/${locale}/calendar`,
      icon: IconCalendar,
      active: pathname.includes('/calendar'),
    },
    {
      id: 'ideas',
      label: t('nav.ideas'),
      href: `/old/${locale}/ideas`,
      icon: IconLightbulb,
      active: pathname.includes('/ideas'),
    },
    {
      id: 'settings',
      label: t('nav.settings'),
      href: `/old/${locale}/settings`,
      icon: IconSettings,
      active: pathname.includes('/settings'),
    },
  ];

  return (
    <nav
      className="md:hidden fixed bottom-0 inset-x-0 z-30 bg-white/95 backdrop-blur-md border-t border-[#F0E6E3] text-[#746365] py-1.5 px-2 flex justify-around items-center select-none"
      aria-label={t('nav.mobileNavAria')}
    >
      {navItems.map((item) => {
        const Icon = item.icon;
        return (
          <Link
            key={item.id}
            href={item.href}
            className={`relative flex flex-col items-center justify-center py-1 px-2 rounded-lg text-xs font-medium transition-colors ${
              item.active ? 'text-[#A13F5B] font-semibold' : 'text-[#746365] hover:text-[#2D2526]'
            }`}
          >
            <Icon className="w-5 h-5 mb-0.5" size={20} />
            <span className="truncate max-w-[68px] text-[10px] sm:text-[11px]">{item.label}</span>
            <NavigationPending variant="mobile" />
          </Link>
        );
      })}
    </nav>
  );
}
