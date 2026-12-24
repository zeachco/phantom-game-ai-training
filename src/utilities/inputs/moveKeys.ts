/**
 * The movement keys every game shares: the four arrows and WASD.
 *
 * Each game maps a direction onto its own channels — cave has two signed
 * stick axes, circuit a throttle and two steering channels, climb a left and
 * a right, highway a forward and a reverse — so the key map lives here once
 * and the games keep only the mapping.
 */
export type MoveDirection = 'up' | 'down' | 'left' | 'right';

/** the direction one key drives, or undefined for any other key */
export function moveDirectionOf(key: string): MoveDirection | undefined {
  switch (key) {
    case 'ArrowUp':
    case 'w':
    case 'W':
      return 'up';
    case 'ArrowDown':
    case 's':
    case 'S':
      return 'down';
    case 'ArrowLeft':
    case 'a':
    case 'A':
      return 'left';
    case 'ArrowRight':
    case 'd':
    case 'D':
      return 'right';
  }
}
