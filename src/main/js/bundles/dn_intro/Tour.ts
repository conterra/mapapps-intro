///
/// Copyright (C) 2017-2026 con terra GmbH (info@conterra.de)
///
/// Licensed under the Apache License, Version 2.0 (the "License");
/// you may not use this file except in compliance with the License.
/// You may obtain a copy of the License at
///
///         http://www.apache.org/licenses/LICENSE-2.0
///
/// Unless required by applicable law or agreed to in writing, software
/// distributed under the License is distributed on an "AS IS" BASIS,
/// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
/// See the License for the specific language governing permissions and
/// limitations under the License.
///

import {driver, type Config, type Driver, type DriveStep} from "driver.js";
import {TourEvents} from "./TourEvents";
import {Evented, EventHandle} from "apprt-core/Events";
import {ActionConfig} from "./Action";
import ActionFactory from "./ActionFactory";
import {InjectedReference} from "apprt-core/InjectedReference";
import {LocalVariableNavIndexStorage, NavIndexStorage} from "./NavIndexStorage";
import DoNotShowTourAgain from "./DoNotShowTourAgain";
import PopoverModification from "./PopoverModification";

import type {MapWidgetModel} from "map-widget/api";

export default class Tour {
    private readonly tourConfig: TourConfig;
    private tour: Driver | undefined;
    #actionFactory: InjectedReference<ActionFactory>;
    private readonly eventChannel = new TourEventChannel();
    private readonly navIndexStorage: NavIndexStorage = new LocalVariableNavIndexStorage();
    private readonly eventHandles: EventHandle[] = [];
    private _mapWidgetModel: InjectedReference<MapWidgetModel>;
    private _properties!: Record<string, any>;
    _i18n: {get: () => I18n} = {
        get() {
            return {
                ui: {
                    doNotShowIntroAgain: "Do not show this introduction again",
                    popoverCloseButtonAriaLabel: "Close"
                }
            };
        }
    };

    constructor(properties: TourConfig) {
        this.tourConfig = properties;
        this.registerNavigationEventHooks();
    }

    activate(): void {
        const props = this._properties;
        if (DoNotShowTourAgain.isTourHidden()) {
            return;
        }

        if (props.startIntroOnStartup && this._mapWidgetModel) {
            this.getView().then(() => {
                this.startTour();
            });
        } else if (props.startIntroOnStartup) {
            this.startTour();
        }
    }

    startTour(): void {
        this.stopTour();
        const tour = this.tour = driver(this.tourConfig);
        const steps = this.tourConfig.steps;

        this.watchOnNextEvent();
        this.watchOnPrevEvent();

        PopoverModification.enclosePopoverTitleInHtmlElement(steps, this._properties.popoverTitleHtmlElement);
        PopoverModification.replaceAriaLabelOnCloseButton(steps, this._i18n.get().ui.popoverCloseButtonAriaLabel);
        DoNotShowTourAgain.addDoNotShowAgainCheckboxToStep(steps[0], {
            labelText: this._i18n.get().ui.doNotShowIntroAgain
        });
        tour.setSteps(steps);

        const startIndex = Math.max(this.navIndexStorage.get(), 0);
        const startStep = steps[startIndex];
        waitForElement(startStep?.element).then(() => {
            // Abort if the tour was stopped or restarted while we were waiting.
            if (this.tour !== tour) {
                return;
            }
            tour.drive(startIndex);
        });
        this.enablePersistingTourPosition();
    }

    stopTour(): void {
        this.eventHandles.forEach(handle => handle.remove());
        this.tour?.destroy();
    }

    set actionFactory(actionFactory: ActionFactory) {
        this.#actionFactory = actionFactory;
    }

    private registerNavigationEventHooks(): void {
        // A hook for an event can only be set once. Therefore, we emit a custom event to be able to register to this
        // event multiple times.
        // The events are delivered asynchronously, while options.state is driver.js' live state object.
        // Therefore, the index of the current step is captured here, when the hook is called.
        this.tourConfig.onNextClick = (element, step, options) => {
            this.eventChannel.emit("nextClick", {element, step, options, activeIndex: options.state.activeIndex});

            // Wait for the tool actions on the next step to complete before moving to the next step
            setTimeout(() => {
                this.tour?.moveNext();
            }, getDelayFromStep(step));

            function getDelayFromStep(step: DriveStepWithSideEffect): number {
                if (Object.hasOwn(step, "onNext")) {
                    const customDelay = step.onNext?.delay;
                    if (customDelay === undefined || customDelay <= 0) {
                        return 100;
                    } else {
                        return customDelay;
                    }
                }
                return 100;
            }
        };

        this.tourConfig.onPrevClick = (element, step, options) => {
            this.eventChannel.emit("prevClick", {element, step, options, activeIndex: options.state.activeIndex});

            // Wait for the tool actions on the previous step to complete before moving to the previous step
            setTimeout(() => {
                this.tour?.movePrevious();
            }, getDelayFromStep(step));

            function getDelayFromStep(step: DriveStepWithSideEffect): number {
                if (Object.hasOwn(step, "onPrev")) {
                    const customDelay = step.onPrev?.delay;
                    if (customDelay === undefined || customDelay <= 0) {
                        return 100;
                    } else {
                        return customDelay;
                    }
                }
                return 100;
            }
        };
    }

    private watchOnNextEvent(): void {
        const handle = this.eventChannel.on("nextClick", (event) => {
            const activeIndex = event.activeIndex ?? 0;
            const step = this.getStep(this.tourConfig.steps, activeIndex);
            if (step && step.onNext) {
                if (!this.#actionFactory) {
                    throw new Error("ActionFactory is not set.");
                }
                this.#actionFactory.createAction(step.onNext, step.element as string).execute();
            }
        });
        this.eventHandles.push(handle);
    }

    private watchOnPrevEvent(): void {
        const handle = this.eventChannel.on("prevClick", (event) => {
            const activeIndex = event.activeIndex ?? 0;
            const step = this.getStep(this.tourConfig.steps, activeIndex);
            if (step && step.onPrev) {
                if (!this.#actionFactory) {
                    throw new Error("ActionFactory is not set.");
                }
                this.#actionFactory.createAction(step.onPrev, step.element as string).execute();
            }
        });
        this.eventHandles.push(handle);
    }

    private getStep(
        steps: DriveStepWithSideEffect[],
        stepIndex: number | undefined
    ): DriveStepWithSideEffect | undefined {
        if (steps && stepIndex !== undefined && stepIndex >= 0) {
            return steps[stepIndex];
        }
    }

    private enablePersistingTourPosition(): void {
        const indexStorage = this.navIndexStorage;
        const nextClickHandle = this.eventChannel.on("nextClick", (event) => {
            const activeIndex = event.activeIndex;
            const hasNextStep = activeIndex !== undefined && activeIndex + 1 < this.tourConfig.steps.length;
            if (hasNextStep) {
                indexStorage.save(activeIndex + 1);
            } else {
                indexStorage.clear();
            }
        });
        this.eventHandles.push(nextClickHandle);

        const prevClickHandle = this.eventChannel.on("prevClick", (event) => {
            const activeIndex = event.activeIndex;
            const previousIndex = activeIndex === undefined ? -1 : activeIndex - 1;
            if (previousIndex > 0) {
                indexStorage.save(previousIndex);
            } else {
                indexStorage.clear();
            }
        });
        this.eventHandles.push(prevClickHandle);
    }

    private getView(): Promise<__esri.MapView | __esri.SceneView | undefined> {
        const mapWidgetModel = this._mapWidgetModel;
        if (!mapWidgetModel) {
            return Promise.reject("MapWidgetModel is not set.");
        }
        return new Promise((resolve) => {
            if (mapWidgetModel.view) {
                resolve(mapWidgetModel.view);
            } else {
                const watcher = mapWidgetModel.watch("view", ({value: view}) => {
                    watcher.remove();
                    resolve(view);
                });
            }
        });
    }
}

interface TourConfig extends Config {
    steps: DriveStepWithSideEffect[];
}

class TourEventChannel extends Evented<TourEvents> {
}

export interface DriveStepWithSideEffect extends DriveStep {
    onNext?: ActionConfig<any>;
    onPrev?: ActionConfig<any>;
}

interface I18n {
    ui: {
        doNotShowIntroAgain: string;
        popoverCloseButtonAriaLabel: string;
    };
}

/**
 * Waits for an element to be available to be selected
 */
function waitForElement(selector: string | Element | (() => Element) | undefined, timeout = 5000): Promise<void> {
    if (!selector || typeof selector !== "string") {
        return Promise.resolve();
    }
    if (document.querySelector(selector)) {
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        const start = Date.now();
        const intervalId = setInterval(() => {
            if (document.querySelector(selector) || Date.now() - start >= timeout) {
                clearInterval(intervalId);
                resolve();
            }
        }, 50);
    });
}

