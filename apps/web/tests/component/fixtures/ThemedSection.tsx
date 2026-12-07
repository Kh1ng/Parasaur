import React from 'react';
import { CustomThemesSection } from '../../../src/components/CustomThemesSection.js';
import { ThemePicker } from '../../../src/components/ThemePicker.js';

/** The picker and the custom-theme editor together: selection lives in the
 * picker, the editor manages the list. */
export function ThemedSection() {
  return (
    <div>
      <ThemePicker />
      <CustomThemesSection />
    </div>
  );
}
