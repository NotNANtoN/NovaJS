import { Resource } from 'nova_ecs/resource';
import type { StatusBar } from './status_bar';

export const StatusBarResource = new Resource<StatusBar>('StatusBar');
