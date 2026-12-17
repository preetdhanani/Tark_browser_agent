import { ActionExecutor } from './actionExecutor.ts';

declare global {
  interface Window {
    ActionExecutor?: typeof ActionExecutor;
    actionExecutorInstance?: ActionExecutor;
    actionExecutor?: ActionExecutor;
  }
}

if (typeof window !== 'undefined') {
  window.ActionExecutor = window.ActionExecutor || ActionExecutor;
  window.actionExecutorInstance = window.actionExecutorInstance || new ActionExecutor();
  window.actionExecutor = window.actionExecutor || window.actionExecutorInstance;
}
