import { useEffect, useState } from 'react';
import { Platform, type ViewStyle } from 'react-native';

/** Safari's visible area shrinks for the keyboard independently of 100vh. */
export function usePhoneViewport(): ViewStyle | undefined {
  const [height, setHeight] = useState<number>();
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return;
    const viewport = window.visualViewport;
    const update = () => setHeight(Math.floor(viewport?.height ?? window.innerHeight));
    update();
    viewport?.addEventListener('resize', update);
    window.addEventListener('resize', update);
    return () => { viewport?.removeEventListener('resize', update); window.removeEventListener('resize', update); };
  }, []);
  return height ? { height, maxHeight: height, minHeight: 0, flex: undefined, width: '100%' } : undefined;
}
