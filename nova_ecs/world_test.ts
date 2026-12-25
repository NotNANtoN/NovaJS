import 'jasmine';
import { right } from 'nova_ecs/either';
import { v4 } from 'uuid';
import { ArgModifier } from './arg_modifier';
import { Emit, EmitNow, Entities, GetEntity, GetWorld, QueryResults, RunQuery, UUID } from './arg_types';
import { Component } from './component';
import { Entity } from './entity';
import { AddEvent, DeleteEvent, EcsEvent } from './events';
import { FirstAvailable } from './first_available';
import { Optional } from './optional';
import { Plugin } from './plugin';
import { Query } from './query';
import { Resource } from './resource';
import { System } from './system';
import { SingletonComponent, World } from './world';

const FOO_COMPONENT = new Component<{ x: number }>('foo');
const BAR_COMPONENT = new Component<{ y: string }>('bar');
const BAZ_RESOURCE = new Resource<{ z: string[] }>('baz');

const FOO_BAR_SYSTEM = new System({
    name: 'foobar',
    args: [FOO_COMPONENT, BAR_COMPONENT, BAZ_RESOURCE] as const,
    step: (foo, bar, baz) => {
        bar.y = bar.y + `${foo.x}`;
        foo.x = bar.y.length;
        baz.z.push(bar.y);
    }
});

class MutableObject {
    constructor(public val: string) { }
}

const MUTABLE_COMPONENT = new Component<MutableObject>('MutableComponent');

describe('world', () => {
    let world: World;
    beforeEach(() => {
        world = new World();
    });

    it('can step an empty world', () => {
        world.step();
    });

    it('throws an error if a system is added before its resources', () => {
        expect(() => world.addSystem(FOO_BAR_SYSTEM))
            .toThrowError('World is missing Resource(baz) needed for System(foobar)');
    });

    it('passes components to a system', () => {
        const stepData: [number, string][] = [];
        const testSystem = new System({
            name: 'TestSystem',
            args: [FOO_COMPONENT, BAR_COMPONENT] as const,
            step: (fooData, barData) => {
                stepData.push([fooData.x, barData.y]);
            }
        });

        world.addSystem(testSystem);
        world.entities.set(v4(), new Entity()
            .addComponent(FOO_COMPONENT, { x: 123 })
            .addComponent(BAR_COMPONENT, { y: 'asdf' })

        );
        world.step();

        expect(stepData).toEqual([[123, 'asdf']]);
    });

    it('passes entities to a system added after the entities', () => {
        const stepData: [number, string][] = [];
        const testSystem = new System({
            name: 'TestSystem',
            args: [FOO_COMPONENT, BAR_COMPONENT] as const,
            step: (fooData, barData) => {
                stepData.push([fooData.x, barData.y]);
            }
        });

        world.entities.set(v4(), new Entity()
            .addComponent(FOO_COMPONENT, { x: 123 })
            .addComponent(BAR_COMPONENT, { y: 'asdf' })
        );
        world.addSystem(testSystem);
        world.step();

        expect(stepData).toEqual([[123, 'asdf']]);
    });

    it('allows systems to modify components', () => {
        const stepData: number[] = [];
        const testSystem = new System({
            name: 'TestSystem',
            args: [FOO_COMPONENT] as const,
            step: (fooData) => {
                fooData.x += 1;
                stepData.push(fooData.x);
            }
        });

        world.addSystem(testSystem);
        world.entities.set(v4(), new Entity()
            .addComponent(FOO_COMPONENT, { x: 0 }));

        world.step();
        world.step();
        world.step();

        expect(stepData).toEqual([1, 2, 3]);
    });

    it('fulfills queries', () => {
        const query = new Query([FOO_COMPONENT, BAR_COMPONENT, UUID] as const, "TestQuery");
        const stepData: [number, string, string][] = [];
        const testSystem = new System({
            name: 'TestSystem',
            args: [query] as const,
            step: (queryData) => {
                for (let [{ x }, { y }, uuid] of queryData) {
                    stepData.push([x, y, uuid]);
                }
            }
        });

        world.addSystem(testSystem);
        world.entities.set(v4(), new Entity()
            .addComponent(FOO_COMPONENT, { x: 0 }));
        world.entities.set('example uuid', new Entity()
            .addComponent(FOO_COMPONENT, { x: 123 })
            .addComponent(BAR_COMPONENT, { y: 'asdf' }));

        world.step();

        // Appears three times because each entity ran the testSystem
        // including the singleton entity.
        expect(stepData).toEqual([
            [123, 'asdf', 'example uuid'],
            [123, 'asdf', 'example uuid'],
            [123, 'asdf', 'example uuid']
        ]);
    });

    it('passes resources to systems', () => {
        const stepData: string[][] = [];
        const testSystem = new System({
            name: 'TestSystem',
            args: [BAZ_RESOURCE, FOO_COMPONENT] as const,
            step: ({ z }) => {
                stepData.push([...z]);
            }
        });

        world.resources.set(BAZ_RESOURCE, { z: ['foo', 'bar'] });
        world.addSystem(testSystem);
        world.entities.set(v4(), new Entity()
            .addComponent(FOO_COMPONENT, { x: 123 }));

        world.step();

        expect(stepData).toEqual([['foo', 'bar']]);
    })

    it('passes uuid to systems', () => {
        const stepData: string[] = [];
        const testSystem = new System({
            name: 'TestSystem',
            args: [UUID, FOO_COMPONENT] as const,
            step: (uuid) => {
                stepData.push(uuid);
            }
        });

        world.resources.set(BAZ_RESOURCE, { z: ['foo', 'bar'] });
        world.addSystem(testSystem);
        world.entities.set('entityUuid', new Entity()
            .addComponent(FOO_COMPONENT, { x: 123 }));

        world.step();

        expect(stepData).toEqual(['entityUuid']);
    });

    it('runs systems in topological order', () => {
        const stepData: string[] = [];

        const secondSystem = new System({
            name: 'SecondSystem',
            args: [BAR_COMPONENT] as const,
            step: (bar) => {
                bar.y = 'second';
                stepData.push(bar.y);
            }
        });
        const firstSystem = new System({
            name: 'FirstSystem',
            args: [BAR_COMPONENT] as const,
            step: (bar) => {
                bar.y = 'first';
                stepData.push(bar.y);
            },
            before: [secondSystem],
        });
        const fourthSystem = new System({
            name: 'FourthSystem',
            args: [BAR_COMPONENT] as const,
            step: (bar) => {
                bar.y = 'fourth';
                stepData.push(bar.y);
            },
        });
        const thirdSystem = new System({
            name: 'ThirdSystem',
            args: [BAR_COMPONENT] as const,
            step: (bar) => {
                bar.y = 'third';
                stepData.push(bar.y);
            },
            after: [secondSystem],
            before: [fourthSystem],
        });

        const world = new World();

        // Add systems in a random order
        let systems = [firstSystem, secondSystem, thirdSystem, fourthSystem];
        while (systems.length > 0) {
            const index = Math.floor(Math.random() * systems.length);
            world.addSystem(systems[index]);
            systems = [...systems.slice(0, index), ...systems.slice(index + 1)];
        }

        world.entities.set(v4(), new Entity()
            .addComponent(BAR_COMPONENT, { y: 'unset' }));

        world.step();

        expect(stepData).toEqual(['first', 'second', 'third', 'fourth']);
    });

    // it('supports referencing systems by name for ordering', () => {
    //     const stepData: string[] = [];

    //     const secondSystem = new System({
    //         name: 'SecondSystem',
    //         args: [BAR_COMPONENT] as const,
    //         step: (bar) => {
    //             bar.y = 'second';
    //             stepData.push(bar.y);
    //         }
    //     });
    //     const firstSystem = new System({
    //         name: 'FirstSystem',
    //         args: [BAR_COMPONENT] as const,
    //         step: (bar) => {
    //             bar.y = 'first';
    //             stepData.push(bar.y);
    //         },
    //         before: ['SecondSystem'],
    //     });
    //     const fourthSystem = new System({
    //         name: 'FourthSystem',
    //         args: [BAR_COMPONENT] as const,
    //         step: (bar) => {
    //             bar.y = 'fourth';
    //             stepData.push(bar.y);
    //         },
    //     });
    //     const thirdSystem = new System({
    //         name: 'ThirdSystem',
    //         args: [BAR_COMPONENT] as const,
    //         step: (bar) => {
    //             bar.y = 'third';
    //             stepData.push(bar.y);
    //         },
    //         after: ['SecondSystem'],
    //         before: ['FourthSystem'],
    //     });

    //     const world = new World();

    //     // Add systems in a random order
    //     let systems = [firstSystem, secondSystem, thirdSystem, fourthSystem];
    //     while (systems.length > 0) {
    //         const index = Math.floor(Math.random() * systems.length);
    //         world.addSystem(systems[index]);
    //         systems = [...systems.slice(0, index), ...systems.slice(index + 1)];
    //     }

    //     world.entities.set(v4(), new Entity()
    //         .addComponent(BAR_COMPONENT, { y: 'unset' }));

    //     world.step();

    //     expect(stepData).toEqual(['first', 'second', 'third', 'fourth']);
    // });

    it('supports optional arguments in systems', () => {
        const stepData: [number, string | undefined][] = [];

        const testSystem = new System({
            name: 'TestSystem',
            args: [FOO_COMPONENT, Optional(BAR_COMPONENT)] as const,
            step: (foo, maybeBar) => {
                stepData.push([foo.x, maybeBar?.y]);
            },
        });

        world.addSystem(testSystem);
        world.entities.set(v4(), new Entity()
            .addComponent(FOO_COMPONENT, { x: 123 })
            .addComponent(BAR_COMPONENT, { y: 'FooBar' }));

        world.entities.set(v4(), new Entity()
            .addComponent(FOO_COMPONENT, { x: 456 }));

        world.step();

        expect(stepData).toContain([123, 'FooBar']);
        expect(stepData).toContain([456, undefined]);
    });

    it('supports optional arguments in queries', () => {
        const query = new Query([FOO_COMPONENT, Optional(BAR_COMPONENT), UUID] as const);
        const stepData: [number, number, string | undefined][] = [];
        const testSystem = new System({
            name: 'TestSystem',
            args: [FOO_COMPONENT, query] as const,
            step: (foo, queryData) => {
                for (let [{ x }, maybeBar] of queryData) {
                    stepData.push([foo.x, x, maybeBar?.y]);
                }
            }
        });

        world.addSystem(testSystem);
        world.entities.set(v4(), new Entity()
            .addComponent(FOO_COMPONENT, { x: 123 }));
        world.entities.set('example uuid', new Entity()
            .addComponent(FOO_COMPONENT, { x: 456 })
            .addComponent(BAR_COMPONENT, { y: 'asdf' }));

        world.step();

        // On each run of testSystem (which runs for both entities), the query
        // iterates over each matching entity, which is why there are four results.
        expect(stepData).toContain([123, 123, undefined]);
        expect(stepData).toContain([123, 456, 'asdf']);
        expect(stepData).toContain([456, 123, undefined]);
        expect(stepData).toContain([456, 456, 'asdf']);
    });

    it('loads plugins', () => {
        const stepData: string[] = [];
        const plugin: Plugin = {
            name: 'Test Plugin',
            build: (world) => {
                world.entities.set(v4(), new Entity()
                    .addComponent(BAR_COMPONENT, { y: 'plugin component' }));
                world.addSystem(new System({
                    name: 'TestSystem',
                    args: [BAR_COMPONENT],
                    step: (bar) => {
                        stepData.push(bar.y);
                    }
                }));
            }
        };

        world.addPlugin(plugin);
        world.step();

        expect(stepData).toEqual(['plugin component']);
    });

    it('removes a plugin', () => {
        const stepData: string[] = [];
        const testSystem = new System({
            name: 'TestSystem',
            args: [BAR_COMPONENT],
            step: (bar) => {
                stepData.push(bar.y);
            }
        });
        const plugin: Plugin = {
            name: 'Test Plugin',
            build(world) {
                world.entities.set(v4(), new Entity()
                    .addComponent(BAR_COMPONENT, { y: 'plugin component' }));
                world.addSystem(testSystem);
            },
            remove(world) {
                world.removeSystem(testSystem);
            }
        };

        world.addPlugin(plugin);
        world.step();

        expect(stepData).toEqual(['plugin component']);

        world.removePlugin(plugin);
        expect(world.plugins.has(plugin)).toBeFalse();

        world.step();
        // No additional data is added
        expect(stepData).toEqual(['plugin component']);
    });

    it('supports modifying an existing entity\'s components', () => {
        const barData: string[] = [];
        const fooBarData: [number, string][] = [];
        const barSystem = new System({
            name: 'BarSystem',
            args: [BAR_COMPONENT] as const,
            step: (bar) => {
                barData.push(bar.y);
            }
        });

        const fooBarSystem = new System({
            name: 'FooBarSystem',
            args: [FOO_COMPONENT, BAR_COMPONENT] as const,
            step: (foo, bar) => {
                bar.y = 'changed by foo';
                fooBarData.push([foo.x, bar.y]);
            },
            before: new Set([barSystem])
        });

        world.addSystem(fooBarSystem);
        world.addSystem(barSystem);

        const uuid = v4();
        world.entities.set(uuid, new Entity());
        const entity = world.entities.get(uuid)!;
        world.step();
        entity.components.set(BAR_COMPONENT, { y: 'added bar' });
        world.step();
        entity.components.set(FOO_COMPONENT, { x: 123 });
        world.step();
        entity.components.delete(FOO_COMPONENT);
        world.step();
        entity.components.delete(BAR_COMPONENT);
        world.step();

        expect(barData).toEqual(['added bar', 'changed by foo', 'changed by foo']);
        expect(fooBarData).toEqual([[123, 'changed by foo']])
    });

    it('removes entities', () => {
        const stepData: [string, number][] = [];

        const testSystem = new System({
            name: 'TestSystem',
            args: [BAR_COMPONENT, FOO_COMPONENT] as const,
            step: ({ y }, foo) => {
                foo.x += 1;
                stepData.push([y, foo.x]);
            }
        });

        world.entities.set('e1 uuid', new Entity()
            .addComponent(BAR_COMPONENT, { y: 'e1' })
            .addComponent(FOO_COMPONENT, { x: 0 }));
        world.entities.set(v4(), new Entity()
            .addComponent(BAR_COMPONENT, { y: 'e2' })
            .addComponent(FOO_COMPONENT, { x: 0 }));

        world.addSystem(testSystem);
        world.step();
        const e1 = world.entities.get('e1 uuid');
        const entity = new Entity(e1?.name, e1?.components);
        expect(entity).toBeDefined();
        world.entities.delete('e1 uuid');
        world.step();
        world.entities.set(v4(), entity!);
        world.step();

        expect(stepData).toEqual([
            ['e1', 1],
            ['e2', 1],
            // e1 removed
            ['e2', 2],
            // e1 added back in
            ['e2', 3],
            ['e1', 2]
        ]);
    });

    it('provides a singleton entity', () => {
        const stepData: string[] = [];

        const testSystem = new System({
            name: 'TestSystem',
            args: [BAR_COMPONENT] as const,
            step: ({ y }) => {
                stepData.push(y);
            }
        });

        world.singletonEntity.components.set(BAR_COMPONENT, { y: 'singleton' });
        world.addSystem(testSystem);
        world.step();

        expect(stepData).toEqual(['singleton']);
    });

    it('does not permit the singleton entity to be removed', () => {
        expect(() => world.entities.delete('singleton'))
            .toThrowError('Can not delete the singleton entity');
    });

    it('does not allow systems to have the same name', () => {
        const system1 = new System({
            name: 'TestSystem',
            args: [FOO_COMPONENT],
            step: () => { }
        });

        const system2 = new System({
            name: 'TestSystem',
            args: [FOO_COMPONENT],
            step: () => { }
        });

        world.addSystem(system1);

        expect(() => world.addSystem(system2))
            .toThrowError(`A system with name ${system2.name} already exists`);
    });

    it('does not allow resources to have the same name', () => {
        const resource1 = new Resource('TestResource');
        const resource2 = new Resource('TestResource');

        world.resources.set(resource1, 'foobar');
        expect(() => world.resources.set(resource2, 'foobar'))
            .toThrowError(`A resource with name ${resource2.name} already exists`);
    });

    it('catches component name conflicts when required by systems', () => {
        const component1 = new Component<string>('TestComponent');
        const component2 = new Component<string>('TestComponent');

        const testSystem = new System({
            name: 'TestSystem',
            args: [component1, component2] as const,
            step: () => { }
        });

        expect(() => world.addSystem(testSystem))
            .toThrowError(`A component with name ${component1.name} already exists`);
    });

    it('catches component name conflicts', () => {
        const component1 = new Component<string>('TestComponent');
        const component2 = new Component<string>('TestComponent');

        world.addComponent(component1);

        expect(() => world.addComponent(component2))
            .toThrowError(`A component with name ${component1.name} already exists`);
    });

    xit('catches component name conflicts when adding them to entities', () => {
        const component1 = new Component<string>('TestComponent');
        const component2 = new Component<string>('TestComponent');

        const uuid = v4();
        world.entities.set(uuid, new Entity()
            .addComponent(component1, 'foobar'));
        const handle = world.entities.get(uuid);

        expect(() => handle!.components.set(component2, 'foobar'))
            .toThrowError(`A component with name ${component1.name} already exists`);
    });

    it('provides systems with access to the entity handle', () => {
        const fooValues = new Set<number>();
        const testSystem = new System({
            name: 'TestSystem',
            args: [GetEntity, FOO_COMPONENT] as const,
            step: (entity) => {
                fooValues.add(entity.components.get(FOO_COMPONENT)!.x);
            }
        });

        world.entities.set(v4(), new Entity()
            .addComponent(FOO_COMPONENT, { x: 4 })
        );
        world.entities.set(v4(), new Entity()
            .addComponent(FOO_COMPONENT, { x: 7 })
        );

        world.addSystem(testSystem);
        world.step();

        expect(fooValues).toEqual(new Set([4, 7]));
    });

    it('provides access to components in the entity handle', () => {
        const barData: string[] = [];
        const testSystem = new System({
            name: 'TestSystem',
            args: [GetEntity, FOO_COMPONENT] as const,
            step: (entity) => {
                // Entity is known to have foo. Get bar from it too.
                const data = entity.components.get(BAR_COMPONENT);
                if (data) {
                    barData.push(data.y);
                }
            }
        });

        world.entities.set(v4(), new Entity()
            .addComponent(FOO_COMPONENT, { x: 7 })
            .addComponent(BAR_COMPONENT, { y: 'bar component data' })
        );

        world.addSystem(testSystem);
        world.step();

        expect(barData).toEqual(['bar component data']);
    });

    it('entity handle provides access to components added in the same step', () => {
        const barData: string[] = [];
        const addBarSystem = new System({
            name: 'AddBar',
            args: [GetEntity, FOO_COMPONENT] as const,
            step: (entity) => {
                entity.components.set(BAR_COMPONENT, { y: 'bar component data' });
            }
        });

        const testSystem = new System({
            name: 'TestSystem',
            args: [GetEntity, FOO_COMPONENT] as const,
            step: (entity) => {
                // Entity is known to have foo. Get bar from it too.
                const data = entity.components.get(BAR_COMPONENT);
                if (data) {
                    barData.push(data.y);
                }
            },
            after: [addBarSystem]
        });

        world.entities.set(v4(), new Entity()
            .addComponent(FOO_COMPONENT, { x: 7 })
        );

        world.addSystem(addBarSystem);
        world.addSystem(testSystem);
        world.step();

        expect(barData).toEqual(['bar component data']);
    });

    it('entity handle provides access to entities added in the same step', () => {
        const barData: string[] = [];
        const addEntitySystem = new System({
            name: 'AddEntity',
            args: [Entities, BAR_COMPONENT] as const,
            step: (entities) => {
                entities.set(v4(), new Entity()
                    .addComponent(FOO_COMPONENT, { x: 123 }));
            }
        });

        const testSystem = new System({
            name: 'TestSystem',
            args: [GetEntity, FOO_COMPONENT] as const,
            step: (entity) => {
                entity.components.set(BAR_COMPONENT, { y: 'bar component data' });
                entity.components.delete(FOO_COMPONENT);
                const data = entity.components.get(BAR_COMPONENT);
                if (data) {
                    barData.push(data.y);
                }
            },
            after: [addEntitySystem]
        });

        world.entities.set(v4(), new Entity()
            .addComponent(BAR_COMPONENT, { y: 'not the right bar' })
        );

        world.addSystem(addEntitySystem);
        world.addSystem(testSystem);
        world.step();

        expect(barData).toEqual(['bar component data']);
    });

    it('supports adding a component to an entity within a system', () => {
        const results: Array<[number, string]> = [];
        const fooSystem = new System({
            name: 'FooSystem',
            args: [GetEntity, FOO_COMPONENT] as const,
            step: (entity, foo) => {
                entity.components.set(BAR_COMPONENT, { y: 'added bar' });
                foo.x = 123;
            }
        });

        const reportSystem = new System({
            name: 'ReportSystem',
            args: [FOO_COMPONENT, BAR_COMPONENT] as const,
            step: (foo, bar) => {
                results.push([foo.x, bar.y]);
            },
            after: new Set([fooSystem])
        });

        world.entities.set(v4(), new Entity()
            .addComponent(FOO_COMPONENT, { x: 4 })
        );

        world.addSystem(fooSystem);
        world.addSystem(reportSystem);
        world.step();

        expect(results).toEqual([[123, 'added bar']]);
    });

    it('provides queries with access to the entity handle', () => {
        const names = new Set<string>();
        const testSystem = new System({
            name: 'TestSystem',
            args: [new Query([GetEntity]), FOO_COMPONENT] as const,
            step: (query) => {
                for (const [entity] of query) {
                    if (entity.name) {
                        names.add(entity.name);
                    }
                }
            }
        });

        world.entities.set(v4(), new Entity()
            .addComponent(FOO_COMPONENT, { x: 4 })
            .setName('entity 1')
        );
        world.entities.set(v4(), new Entity()
            .addComponent(BAR_COMPONENT, { y: 'hello' })
            .setName('entity 2')
        );

        world.addSystem(testSystem);
        world.step();

        expect(names).toEqual(new Set(['entity 1', 'entity 2', 'singleton']));
    });

    it('entity handle components are not part of a draft', () => {
        const testSystem = new System({
            name: 'TestSystem',
            args: [BAR_COMPONENT],
            step: (bar) => {
                bar.y = 'changed bar';
            }
        });

        const uuid = v4();
        world.entities.set(uuid, new Entity()
            .addComponent(BAR_COMPONENT, { y: 'not changed' }));

        const handle = world.entities.get(uuid)!;
        world.addSystem(testSystem);
        world.step();

        expect(handle.components.get(BAR_COMPONENT)?.y)
            .toEqual('changed bar');
    });

    it('supports mutable resources', () => {
        const MutableResource = new Resource<MutableObject>('MutableResource');

        const changeResourceSystem = new System({
            name: 'ChangeResourceSystem',
            args: [MutableResource],
            step: (mutableResource) => {
                mutableResource.val = 'changed';
            }
        });

        const resourceVal = new MutableObject('unchanged');
        world.resources.set(MutableResource, resourceVal);
        world.addSystem(changeResourceSystem);

        world.step();

        expect(resourceVal).toEqual(new MutableObject('changed'));
    });

    it('supports mutable components', () => {
        const changeComponentSystem = new System({
            name: 'ChangeComponentSystem',
            args: [MUTABLE_COMPONENT],
            step: (mutableComponent) => {
                mutableComponent.val = 'changed';
            }
        });

        const componentVal = new MutableObject('unchanged');
        world.entities.set('example uuid', new Entity()
            .addComponent(MUTABLE_COMPONENT, componentVal));

        world.addSystem(changeComponentSystem);

        world.step();

        expect(componentVal).toEqual(new MutableObject('changed'));
    });

    it('runs a delete system when an entity is removed', () => {
        const fooDeleted = new Set<number>();
        const barDeleted = new Set<string>();
        const deleteSystem = new System({
            name: 'barDeleted',
            events: [DeleteEvent],
            args: [BAR_COMPONENT, FOO_COMPONENT] as const,
            step: (bar, foo) => {
                barDeleted.add(bar.y);
                fooDeleted.add(foo.x);
            }
        });

        world.addSystem(deleteSystem);
        world.entities.set('entity1', new Entity()
            .addComponent(BAR_COMPONENT, { y: 'no foo' }));

        world.entities.set('entity2', new Entity()
            .addComponent(FOO_COMPONENT, { x: 123 })
            .addComponent(BAR_COMPONENT, { y: 'has foo' }));

        world.entities.set('entity3', new Entity()
            .addComponent(FOO_COMPONENT, { x: 321 }));

        world.step();
        world.step();

        world.entities.delete('entity1');
        world.entities.delete('entity2');
        world.entities.delete('entity3');
        world.step();

        expect(barDeleted).toEqual(new Set(['has foo']));
        expect(fooDeleted).toEqual(new Set([123]));
    });

    it('runs a delete system when an entity is removed by a system', () => {
        const fooDeleted = new Set<number>();
        const barDeleted = new Set<string>();
        const onDeleteSystem = new System({
            name: 'barDeleted',
            events: [DeleteEvent],
            args: [BAR_COMPONENT, FOO_COMPONENT] as const,
            step: (bar, foo) => {
                barDeleted.add(bar.y);
                fooDeleted.add(foo.x);
            }
        });

        const deleteBarEntities = new System({
            name: 'deleteBarEntities',
            args: [Entities, UUID, BAR_COMPONENT] as const,
            step: (entities, uuid) => {
                entities.delete(uuid);
            }
        });

        world.addSystem(onDeleteSystem);
        world.entities.set('entity1', new Entity()
            .addComponent(BAR_COMPONENT, { y: 'no foo' }));

        world.entities.set('entity2', new Entity()
            .addComponent(FOO_COMPONENT, { x: 123 })
            .addComponent(BAR_COMPONENT, { y: 'has foo' }));

        world.entities.set('entity3', new Entity()
            .addComponent(FOO_COMPONENT, { x: 321 }));

        world.step();
        world.step();

        world.addSystem(deleteBarEntities);
        world.step();

        expect(barDeleted).toEqual(new Set(['has foo']));
        expect(fooDeleted).toEqual(new Set([123]));
    });

    it('runs an add system when an entity is added', () => {
        let resultUuid: string | undefined;
        let resultEntity: Entity | undefined;
        const AddSystem = new System({
            name: 'AddSystem',
            events: [AddEvent],
            args: [UUID, GetEntity, AddEvent] as const,
            step(uuid, entity) {
                resultUuid = uuid;
                resultEntity = entity;
            }
        });

        world.addSystem(AddSystem);

        const entity = new Entity()
            .addComponent(FOO_COMPONENT, { x: 123 });

        world.step();
        expect(resultUuid).toBeUndefined();
        expect(resultEntity).toBeUndefined();

        const uuid = "some uuid";

        world.entities.set(uuid, entity);
        expect(resultUuid).toBeUndefined();
        expect(resultEntity).toBeUndefined();

        world.step();
        expect(resultUuid).toBe(uuid);
        expect(resultEntity).toBe(entity);

        const entity2 = new Entity()
            .addComponent(BAR_COMPONENT, { y: 'asdf' });

        world.entities.set(uuid, entity2);
        world.step();
        expect(resultUuid).toBe(uuid);
        expect(resultEntity).toBe(entity2);
    });

    it('runs the correct system if an entity\'s components are changed', () => {
        const foobars: [number, string][] = [];
        const fooBarSystem = new System({
            name: "FooBarSystem",
            args: [FOO_COMPONENT, BAR_COMPONENT] as const,
            step: (foo, bar) => {
                foobars.push([foo.x, bar.y]);
            }
        });

        world.addSystem(fooBarSystem);
        world.entities.set('e', new Entity()
            .addComponent(FOO_COMPONENT, { x: 123 })
            .addComponent(BAR_COMPONENT, { y: 'hello' }));

        const entity = world.entities.get('e')!;

        world.step();
        entity.components.delete(FOO_COMPONENT);
        world.step();
        entity.components.set(FOO_COMPONENT, { x: 456 });
        world.step();

        expect(foobars).toEqual([[123, 'hello'], [456, 'hello']]);
    });

    it('runs systems triggered by events on the next step', () => {
        const AddEvent = new EcsEvent<number>();

        const fooVals: number[] = [];
        const fooSystem = new System({
            name: 'fooSystem',
            events: [AddEvent],
            args: [AddEvent, FOO_COMPONENT] as const,
            step: (add, foo) => {
                foo.x += add;
            }
        });

        const reportSystem = new System({
            name: 'report',
            args: [FOO_COMPONENT],
            step: (foo) => {
                fooVals.push(foo.x);
            }
        });

        world.addSystem(fooSystem);
        world.addSystem(reportSystem);
        world.entities.set('e', new Entity()
            .addComponent(FOO_COMPONENT, { x: 100 }));

        world.step();
        world.emit(AddEvent, 5);
        world.step();
        world.step();
        world.emit(AddEvent, 7);
        world.step();
        world.emit(AddEvent, 9);

        expect(fooVals).toEqual([100, 105, 105, 112]);
    });

    it('allows systems to emit new events', () => {
        const AddEvent = new EcsEvent<number>();

        const fooVals: number[] = [];
        const fooSystem = new System({
            name: 'fooSystem',
            events: [AddEvent],
            args: [AddEvent, FOO_COMPONENT] as const,
            step: (add, foo) => {
                foo.x += add;
            }
        });

        const reportSystem = new System({
            name: 'report',
            args: [FOO_COMPONENT],
            step: (foo) => {
                fooVals.push(foo.x);
            }
        });

        const emitSystem = new System({
            name: 'emitEvent',
            args: [Emit, BAR_COMPONENT] as const,
            step: (emit) => {
                emit(AddEvent, 10);
            }
        });

        world.singletonEntity.components.set(BAR_COMPONENT, { y: '' });
        world.addSystem(fooSystem);
        world.addSystem(reportSystem);
        world.addSystem(emitSystem);
        world.entities.set('e', new Entity()
            .addComponent(FOO_COMPONENT, { x: 100 }));

        world.step();
        world.step();
        world.step();
        world.step();

        // How this works...
        // Step event starts:
        //   emitSystem emits the event to update foo <-------v-- These may be swapped
        //   reportSystem reports the current value of foo <--|
        // Add event starts:
        //   fooSystem adds to foo.
        expect(fooVals).toEqual([100, 110, 120, 130]);
    });

    it('runs systems triggered by emitNow immediately', () => {
        const AddEvent = new EcsEvent<number>();

        const fooVals: number[] = [];
        const fooSystem = new System({
            name: 'fooSystem',
            events: [AddEvent],
            args: [AddEvent, FOO_COMPONENT] as const,
            step: (add, foo) => {
                foo.x += add;
            }
        });

        const emitSystem = new System({
            name: 'emitEvent',
            args: [EmitNow, FOO_COMPONENT, Entities, UUID] as const,
            step: (emitNow, foo, entities, uuid) => {
                emitNow(AddEvent, 10);
                fooVals.push(foo.x);
                entities.delete(uuid);
            }
        });

        world.singletonEntity.components.set(BAR_COMPONENT, { y: '' });
        world.addSystem(fooSystem);
        world.addSystem(emitSystem);
        world.entities.set('e', new Entity()
            .addComponent(FOO_COMPONENT, { x: 100 }));

        world.step();
        expect(fooVals).toEqual([110]);
        expect(world.entities.get('e')).toBeUndefined();
    });


    it('allows a system to be triggered by multiple events', () => {
        const FooEvent = new EcsEvent<number>('FooEvent');
        const BarEvent = new EcsEvent<string>('BarEvent');

        const foos: number[] = [];
        const bars: string[] = [];

        const FooBarSystem = new System({
            name: 'FooBarSystem',
            events: [FooEvent, BarEvent],
            args: [Optional(FooEvent), Optional(BarEvent), SingletonComponent] as const,
            step(foo, bar) {
                if (foo) {
                    foos.push(foo);
                }
                if (bar) {
                    bars.push(bar);
                }
                if (!foo && !bar) {
                    throw new Error('Neither foo nor bar event was defined but system was still run');
                }
            }
        });

        world.addSystem(FooBarSystem);
        world.step();
        world.emit(FooEvent, 123);
        world.step();
        world.emit(BarEvent, 'Hello');
        world.step();
        world.emit(FooEvent, 456);
        world.emit(BarEvent, 'Bye');
        world.step();

        expect(foos).toEqual([123, 456]);
        expect(bars).toEqual(['Hello', 'Bye']);
    });

    it('allows replacing resources', () => {
        const bazes: string[][] = [];
        const getsBaz = new System({
            name: 'GetsBaz',
            args: [BAZ_RESOURCE, SingletonComponent] as const,
            step(baz) {
                bazes.push(baz.z);
            }
        });

        world.resources.set(BAZ_RESOURCE, { z: ['a', 'b'] });
        world.addSystem(getsBaz);
        world.step();

        world.resources.set(BAZ_RESOURCE, { z: ['c', 'd'] });
        world.step();

        expect(bazes).toEqual([
            ['a', 'b'],
            ['c', 'd'],
        ]);
    });

    it('allows event-triggered systems to access resources', () => {
        const bazes: string[][] = [];
        const GetBazEvent = new EcsEvent('GetBazEvent');
        const getsBaz = new System({
            name: 'GetsBaz',
            events: [GetBazEvent],
            args: [BAZ_RESOURCE, SingletonComponent] as const,
            step(baz) {
                bazes.push(baz.z);
            }
        });

        world.resources.set(BAZ_RESOURCE, { z: ['a', 'b'] });
        world.addSystem(getsBaz);
        world.emit(GetBazEvent, undefined);
        world.step();

        world.resources.set(BAZ_RESOURCE, { z: ['fdsa', 'asdf'] });
        world.step();

        world.resources.set(BAZ_RESOURCE, { z: ['c', 'd'] });
        world.emit(GetBazEvent, undefined);
        world.step();

        expect(bazes).toEqual([
            ['a', 'b'],
            ['c', 'd'],
        ]);
    });

    it('does not crash when an event references a non-existant entity', () => {
        const GetBazEvent = new EcsEvent('GetBazEvent');
        world.emit(GetBazEvent, undefined, ['non-existant entity uuid']);
        world.step();
    });

    it('allows getting the world as an argument', () => {
        let gotWorld: World | undefined;
        const getsWorld = new System({
            name: 'GetsWorld',
            args: [GetWorld] as const,
            step(world) {
                gotWorld = world;
            }
        });

        world.addSystem(getsWorld);
        world.step();
        expect(gotWorld).toEqual(world);
    });

    it('runs the correct systems when an entity\'s components change', () => {
        const systemsRun: Set<string>[] = [];
        const fooSystem = new System({
            name: 'FooSystem',
            args: [FOO_COMPONENT] as const,
            step: (foo) => {
                systemsRun[systemsRun.length - 1].add('FooSystem');
                foo.x++;
            }
        });

        const barSystem = new System({
            name: 'BarSystem',
            args: [BAR_COMPONENT] as const,
            step: (bar) => {
                systemsRun[systemsRun.length - 1].add('BarSystem');
                bar.y = bar.y + ' called';
            }
        });

        const fooBarSystem = new System({
            name: 'FooBarSystem',
            args: [FOO_COMPONENT, BAR_COMPONENT] as const,
            step: (foo, bar) => {
                systemsRun[systemsRun.length - 1].add('FooBarSystem');
                foo.x++;
                bar.y = bar.y + ' called';
            }
        });

        world.addSystem(fooSystem);
        world.addSystem(barSystem);
        world.addSystem(fooBarSystem);

        const entity = new Entity();
        world.entities.set('test entity', entity);

        systemsRun.push(new Set());
        world.step();

        entity.components.set(FOO_COMPONENT, { x: 123 });
        systemsRun.push(new Set());
        world.step();

        expect(entity.components.get(FOO_COMPONENT)!.x).toEqual(124);

        entity.components.delete(FOO_COMPONENT);
        entity.components.set(BAR_COMPONENT, { y: 'hello' });
        systemsRun.push(new Set());
        world.step();

        entity.components.set(FOO_COMPONENT, { x: 456 });
        systemsRun.push(new Set());
        world.step();

        expect(systemsRun).toEqual([
            new Set(),
            new Set(['FooSystem']),
            new Set(['BarSystem']),
            new Set(['FooSystem', 'BarSystem', 'FooBarSystem']),
        ]);
    });

    it('handles nested queries correctly', () => {
        const FooQuery = new Query([FOO_COMPONENT] as const);
        const foos: number[][] = [];

        const barSystem = new System({
            name: 'BarSystem',
            args: [FooQuery, BAR_COMPONENT] as const,
            step: (fooQuery) => {
                foos.push(fooQuery.map(([foo]) => foo.x));
            }
        });

        world.addSystem(barSystem);
        const e1 = new Entity()
            .addComponent(BAR_COMPONENT, { y: 'hi' });

        world.entities.set('e1', e1);

        world.step();

        const e2 = new Entity()
            .addComponent(FOO_COMPONENT, { x: 123 });
        world.entities.set('e2', e2);

        world.step();

        expect(foos).toEqual([[], [123]]);
    });

    it('handles replacing components correctly', () => {
        const bars: string[] = [];
        const barSystem = new System({
            name: 'BarSystem',
            args: [BAR_COMPONENT] as const,
            step: ({ y }) => {
                bars.push(y);
            }
        });

        world.addSystem(barSystem);
        const e1 = new Entity()
            .addComponent(BAR_COMPONENT, { y: 'hello' });

        world.entities.set('e1', e1);
        world.step();

        e1.components.set(BAR_COMPONENT, { y: 'bye' });

        world.step();

        expect(bars).toEqual(['hello', 'bye']);
    });

    it('removes a system from the world', () => {
        const foos: number[] = [];
        const bars: string[] = [];

        const fooSystem = new System({
            name: 'FooSystem',
            args: [FOO_COMPONENT] as const,
            step: (foo) => {
                foo.x += 1;
                foos.push(foo.x);
            }
        });

        const barSystem = new System({
            name: 'BarSystem',
            args: [BAR_COMPONENT] as const,
            step: (bar) => {
                bar.y = bar.y + ' asdf';
                bars.push(bar.y);
            }
        });

        const otherBarSystem = new System({
            name: 'BarSystem',
            args: [BAR_COMPONENT] as const,
            step: (bar) => {
                bar.y = bar.y + ' fdsa';
                bars.push(bar.y);
            }
        });

        world.addSystem(fooSystem);
        world.addSystem(barSystem);
        world.entities.set('e1', new Entity()
            .addComponent(FOO_COMPONENT, { x: 123 })
            .addComponent(BAR_COMPONENT, { y: 'asdf' }));

        world.step();

        world.removeSystem(barSystem);
        world.step();
        world.addSystem(otherBarSystem);
        world.step();
        world.removeSystem(barSystem);
        world.step();

        expect(foos).toEqual([124, 125, 126, 127]);
        expect(bars).toEqual(['asdf asdf', 'asdf asdf fdsa',
            'asdf asdf fdsa fdsa']);

        expect(() => {
            world.addSystem(barSystem)
        }).toThrowError(/A system with name/);
    });

    it('removes resources', () => {
        const dependsOnBaz = new System({
            name: 'DependsOnBaz',
            args: [BAZ_RESOURCE] as const,
            step() { }
        });

        world.resources.set(BAZ_RESOURCE, { z: [] });

        expect(world.resources.has(BAZ_RESOURCE)).toBeTrue();

        world.addSystem(dependsOnBaz);
        expect(() => {
            world.resources.delete(BAZ_RESOURCE);
        }).toThrowError(/Cannot remove resource/);

        world.removeSystem(dependsOnBaz);
        expect(world.resources.delete(BAZ_RESOURCE)).toBeTrue();
        expect(world.resources.has(BAZ_RESOURCE)).toBeFalse();
    });

    it('runs queries', () => {
        const fooQuery = new Query([FOO_COMPONENT] as const);
        const barQuery = new Query([BAR_COMPONENT] as const);
        const fooBarQuery = new Query([FOO_COMPONENT, BAR_COMPONENT] as const);

        let fooResults: QueryResults<typeof fooQuery>;
        let barResults: QueryResults<typeof barQuery>;
        let fooBarResults: QueryResults<typeof fooBarQuery>;

        const runQuerySystem = new System({
            name: 'RunQuerySystem',
            args: [RunQuery, SingletonComponent] as const,
            step(runQuery) {
                fooResults = runQuery(fooQuery);
                barResults = runQuery(barQuery);
                fooBarResults = runQuery(fooBarQuery);
            }
        });

        world.addSystem(runQuerySystem);

        world.entities.set('foo', new Entity()
            .addComponent(FOO_COMPONENT, { x: 123 }));

        world.entities.set('bar', new Entity()
            .addComponent(BAR_COMPONENT, { y: 'hello' }));

        world.entities.set('foobar', new Entity()
            .addComponent(FOO_COMPONENT, { x: 456 })
            .addComponent(BAR_COMPONENT, { y: 'bye' }));

        world.step();

        expect(fooResults!).toEqual([
            [{ x: 123 }],
            [{ x: 456 }],
        ]);

        expect(barResults!).toEqual([
            [{ y: 'hello' }],
            [{ y: 'bye' }],
        ]);

        expect(fooBarResults!).toEqual([
            [{ x: 456 }, { y: 'bye' }]
        ]);
    });

    it('runs queries on a single entity', () => {
        const fooQuery = new Query([FOO_COMPONENT] as const);

        let fooResultsOnFoo: QueryResults<typeof fooQuery>;
        let fooResultsOnBar: QueryResults<typeof fooQuery>;
        let fooResultsOnFooBar: QueryResults<typeof fooQuery>;
        let fooResultsOnMissing: QueryResults<typeof fooQuery>;

        const runQuerySystem = new System({
            name: 'RunQuerySystem',
            args: [RunQuery, SingletonComponent] as const,
            step(runQuery) {
                fooResultsOnFoo = runQuery(fooQuery, 'foo');
                fooResultsOnBar = runQuery(fooQuery, 'bar');
                fooResultsOnFooBar = runQuery(fooQuery, 'foobar');
                fooResultsOnMissing = runQuery(fooQuery, 'missing');
            }
        });

        world.addSystem(runQuerySystem);

        world.entities.set('foo', new Entity()
            .addComponent(FOO_COMPONENT, { x: 123 }));

        world.entities.set('bar', new Entity()
            .addComponent(BAR_COMPONENT, { y: 'hello' }));

        world.entities.set('foobar', new Entity()
            .addComponent(FOO_COMPONENT, { x: 456 })
            .addComponent(BAR_COMPONENT, { y: 'bye' }));

        world.step();

        expect(fooResultsOnFoo!).toEqual([[{ x: 123 }]]);
        expect(fooResultsOnBar!).toEqual([]);
        expect(fooResultsOnFooBar!).toEqual([[{ x: 456 }]]);
        expect(fooResultsOnMissing!).toEqual([]);
    });

    it('emits events that occur', () => {
        const addCallback = jasmine.createSpy('addCallback');
        world.events.get(AddEvent).subscribe(addCallback);

        world.entities.set('foo', new Entity()
            .addComponent(FOO_COMPONENT, { x: 123 }));

        world.entities.set('bar', new Entity()
            .addComponent(FOO_COMPONENT, { x: 123 }));

        expect(addCallback).toHaveBeenCalledTimes(2);
    });

    it('re-emits events that are sent into the world', () => {
        const TestEvent = new EcsEvent<string>('TestEvent');
        const testEventCallback = jasmine.createSpy('testEventCallback');
        world.events.get(TestEvent).subscribe(testEventCallback);

        world.emit(TestEvent, 'Hello');
        world.emit(TestEvent, 'world');

        const calls = testEventCallback.calls.all().map(c => c.args);
        expect(calls).toEqual([['Hello'], ['world']]);
    });

    it('events can be emitted to a mix of uuids and entities', () => {
        const TestEvent = new EcsEvent<string>('TestEvent');

        const reported: Set<number> = new Set();
        const ReportSystem = new System({
            name: 'ReportSystem',
            events: [TestEvent],
            args: [FOO_COMPONENT] as const,
            step(foo) {
                reported.add(foo.x);
            }
        });
        world.addSystem(ReportSystem);

        const e0 = new Entity().addComponent(FOO_COMPONENT, { x: 0 });
        const e1 = new Entity().addComponent(FOO_COMPONENT, { x: 1 });
        const e2 = new Entity().addComponent(FOO_COMPONENT, { x: 2 });

        world.entities.set('e0', e0);
        world.entities.set('e1', e1);
        world.entities.set('e2', e2);

        world.emit(TestEvent, 'foo', ['e0', e1]);
        world.step();
        expect(reported).toEqual(new Set([0, 1]));

    });

    it('removeAllPlugins() removes all non-base plugins', () => {
        const stepData: string[] = [];
        const testSystem = new System({
            name: 'TestSystem',
            args: [BAR_COMPONENT],
            step: (bar) => {
                stepData.push(bar.y);
            }
        });
        const plugin: Plugin = {
            name: 'Test Plugin',
            build(world) {
                world.entities.set(v4(), new Entity()
                    .addComponent(BAR_COMPONENT, { y: 'plugin component' }));
                world.addSystem(testSystem);
            },
            remove(world) {
                world.removeSystem(testSystem);
            }
        };

        world.addPlugin(plugin);
        world.step();

        expect(stepData).toEqual(['plugin component']);

        world.removeAllPlugins();
        expect(world.plugins).toEqual(world.basePlugins);

        world.step();
        // No additional data is added
        expect(stepData).toEqual(['plugin component']);
    });

    it('marks entities with their uuid', () => {
        world.entities.set('foo', new Entity());
        expect(world.entities.get('foo')?.uuid).toEqual('foo');
    });

    it('unsubscribes query cache listeners when removing a system', () => {
        world.step();
        const baselineQueries = world.cachedQueryCount;
        const baselineEntitySubs = world.entities.events.setAlways.subscriberCount;
        const baselineResourceSubs = world.resources.events.setAlways.subscriberCount;

        const seen: number[] = [];
        const tempSystem = new System({
            name: 'TempSystem',
            args: [FOO_COMPONENT] as const,
            step: (foo) => {
                seen.push(foo.x);
            },
        });

        world.entities.set('e1', new Entity().addComponent(FOO_COMPONENT, { x: 7 }));
        world.addSystem(tempSystem);
        world.step();

        expect(seen).toEqual([7]);
        expect(world.cachedQueryCount).toBe(baselineQueries + 1);
        expect(world.entities.events.setAlways.subscriberCount).toBe(1);
        expect(world.resources.events.setAlways.subscriberCount).toBe(1);

        world.removeSystem(tempSystem);
        expect(world.cachedQueryCount).toBe(baselineQueries);
        expect(world.entities.events.setAlways.subscriberCount).toBe(baselineEntitySubs);
        expect(world.resources.events.setAlways.subscriberCount).toBe(baselineResourceSubs);

        // Re-adding the removed system still works cleanly.
        world.addSystem(tempSystem);
        world.step();
        expect(seen).toEqual([7, 7]);
        expect(world.cachedQueryCount).toBe(baselineQueries + 1);
    });

    it('keeps shared nested query subscriptions alive when another active system still uses them', () => {
        world.step();
        const baselineQueries = world.cachedQueryCount;

        const sharedSubQuery = new Query([FOO_COMPONENT] as const, 'SharedSubQuery');
        const seenB: number[] = [];
        const sysA = new System({
            name: 'SysA',
            args: [SingletonComponent, sharedSubQuery] as const,
            step: () => { },
        });
        const sysB = new System({
            name: 'SysB',
            args: [SingletonComponent, sharedSubQuery] as const,
            step: (_s, rows) => {
                for (const [foo] of rows) {
                    seenB.push(foo.x);
                }
            },
        });

        world.entities.set('e1', new Entity().addComponent(FOO_COMPONENT, { x: 1 }));
        world.addSystem(sysA);
        world.addSystem(sysB);
        world.step();
        expect(seenB).toEqual([1]);
        // sysA.query + sysB.query + sharedSubQuery = 3 entries
        expect(world.cachedQueryCount).toBe(baselineQueries + 3);

        // Removing sysA must evict sysA.query, but keep sharedSubQuery subscribed for sysB.
        world.removeSystem(sysA);
        expect(world.cachedQueryCount).toBe(baselineQueries + 2);

        // Mutating entities must still invalidate sharedSubQuery for sysB.
        world.entities.set('e2', new Entity().addComponent(FOO_COMPONENT, { x: 2 }));
        world.step();
        expect(seenB).toEqual([1, 1, 2]);

        // Removing sysB evicts both sysB.query and sharedSubQuery.
        world.removeSystem(sysB);
        expect(world.cachedQueryCount).toBe(baselineQueries);
    });

    it('does not crash when a system removes itself mid-step across multiple entities', () => {
        world.step();
        const baselineEntitySubs = world.entities.events.setAlways.subscriberCount;

        const visited: number[] = [];
        const selfRemovingSystem = new System({
            name: 'SelfRemovingSystem',
            args: [FOO_COMPONENT, GetWorld] as const,
            step: (foo, w) => {
                visited.push(foo.x);
                if (visited.length === 1) {
                    w.removeSystem(selfRemovingSystem);
                }
            },
        });

        world.entities.set('e1', new Entity().addComponent(FOO_COMPONENT, { x: 10 }));
        world.entities.set('e2', new Entity().addComponent(FOO_COMPONENT, { x: 20 }));
        world.addSystem(selfRemovingSystem);

        expect(() => world.step()).not.toThrow();
        expect(visited.length).toBe(2);
        expect(world.entities.events.setAlways.subscriberCount).toBe(baselineEntitySubs);

        // System no longer runs on subsequent steps.
        world.step();
        expect(visited.length).toBe(2);
    });

    it('cleans up and preserves Optional(subQuery) listeners when systems are removed', () => {
        world.step();
        const baselineQueries = world.cachedQueryCount;

        const subQuery = new Query([FOO_COMPONENT] as const, 'OptionalSubQuery');
        const seenB: number[] = [];
        const sysA = new System({
            name: 'OptionalSubQuerySysA',
            args: [SingletonComponent, Optional(subQuery)] as const,
            step: () => { },
        });
        const sysB = new System({
            name: 'OptionalSubQuerySysB',
            args: [SingletonComponent, Optional(subQuery)] as const,
            step: (_s, rows) => {
                for (const [foo] of rows ?? []) {
                    seenB.push(foo.x);
                }
            },
        });

        world.entities.set('e1', new Entity().addComponent(FOO_COMPONENT, { x: 1 }));
        world.addSystem(sysA);
        world.addSystem(sysB);
        world.step();
        expect(seenB).toEqual([1]);
        // sysA.query + sysB.query + subQuery = 3 entries
        expect(world.cachedQueryCount).toBe(baselineQueries + 3);

        // Removing sysA must evict sysA.query while keeping subQuery alive for sysB.
        world.removeSystem(sysA);
        expect(world.cachedQueryCount).toBe(baselineQueries + 2);

        world.entities.set('e2', new Entity().addComponent(FOO_COMPONENT, { x: 2 }));
        world.step();
        expect(seenB).toEqual([1, 1, 2]);

        // Removing sysB must evict both sysB.query and subQuery with no leaked listeners.
        world.removeSystem(sysB);
        expect(world.cachedQueryCount).toBe(baselineQueries);
    });

    it('handles Optional(subQuery) with a missing resource across steps and recovers when resource is added', () => {
        const missingResource = new Resource<string>('MissingOptionalSubQueryResource');
        const subQuery = new Query([FOO_COMPONENT, missingResource] as const, 'MissingResSubQuery');
        const seen: Array<Array<[number, string]> | undefined> = [];

        const sys = new System({
            name: 'OptionalMissingResSys',
            args: [SingletonComponent, Optional(subQuery)] as const,
            step: (_s, rows) => {
                seen.push(rows ? rows.map(([foo, res]) => [foo.x, res]) : undefined);
            },
        });

        world.entities.set('e1', new Entity().addComponent(FOO_COMPONENT, { x: 42 }));
        world.addSystem(sys);

        expect(() => world.step()).not.toThrow();
        expect(() => world.step()).not.toThrow();
        expect(() => world.step()).not.toThrow();
        expect(seen).toEqual([undefined, undefined, undefined]);

        // Adding the missing resource allows Optional(subQuery) to recover cleanly.
        world.resources.set(missingResource, 'ready');
        world.step();
        world.step();
        expect(seen).toEqual([
            undefined,
            undefined,
            undefined,
            [[42, 'ready']],
            [[42, 'ready']],
        ]);
    });

    it('handles Optional(subQuery) with a missing resource and recovers when matching entity is deleted', () => {
        const missingResource = new Resource<string>('MissingResDeleteRecovery');
        const subQuery = new Query([FOO_COMPONENT, missingResource] as const, 'MissingResDeleteSubQuery');
        const seen: Array<number | undefined> = [];

        const sys = new System({
            name: 'OptionalMissingResDeleteSys',
            args: [SingletonComponent, Optional(subQuery)] as const,
            step: (_s, rows) => {
                seen.push(rows ? rows.length : undefined);
            },
        });

        world.entities.set('e1', new Entity().addComponent(FOO_COMPONENT, { x: 7 }));
        world.addSystem(sys);

        expect(() => world.step()).not.toThrow();
        expect(() => world.step()).not.toThrow();
        expect(seen).toEqual([undefined, undefined]);

        // Deleting the matching entity lets subQuery succeed with an empty array instead of undefined.
        world.entities.delete('e1');
        world.step();
        world.step();
        expect(seen).toEqual([undefined, undefined, 0, 0]);
    });

    it('handles FirstAvailable([subQueryA, subQueryB]) fallback across steps and cleans up listeners', () => {
        world.step();
        const baselineEntitySubs = world.entities.events.setAlways.subscriberCount;
        const baselineResourceSubs = world.resources.events.setAlways.subscriberCount;

        const missingResource = new Resource<string>('MissingFirstAvailResource');
        const subQueryA = new Query([FOO_COMPONENT, missingResource] as const, 'FirstAvailSubA');
        const subQueryB = new Query([BAR_COMPONENT] as const, 'FirstAvailSubB');
        const seen: string[][] = [];

        const sys = new System({
            name: 'FirstAvailSubQuerySys',
            args: [
                SingletonComponent,
                FirstAvailable<typeof subQueryA | typeof subQueryB>([subQueryA, subQueryB]),
            ] as const,
            step: (_s, rows) => {
                seen.push(rows.map(([comp]) => ('y' in comp ? comp.y : `foo:${comp.x}`)));
            },
        });

        world.entities.set('eFoo', new Entity().addComponent(FOO_COMPONENT, { x: 1 }));
        world.entities.set('eBar1', new Entity().addComponent(BAR_COMPONENT, { y: 'b1' }));
        world.addSystem(sys);

        expect(() => world.step()).not.toThrow();
        expect(() => world.step()).not.toThrow();
        expect(seen).toEqual([['b1'], ['b1']]);

        // Adding another BAR entity must be reflected by the fallback subquery.
        world.entities.set('eBar2', new Entity().addComponent(BAR_COMPONENT, { y: 'b2' }));
        world.step();
        expect(seen).toEqual([['b1'], ['b1'], ['b1', 'b2']]);

        // Adding the missing resource causes subQueryA to succeed and take precedence.
        world.resources.set(missingResource, 'ok');
        world.step();
        expect(seen).toEqual([['b1'], ['b1'], ['b1', 'b2'], ['foo:1']]);

        // Removing the system must clean up sys.query, subQueryA, and subQueryB listeners.
        world.removeSystem(sys);
        expect(world.entities.events.setAlways.subscriberCount).toBe(baselineEntitySubs);
        expect(world.resources.events.setAlways.subscriberCount).toBe(baselineResourceSubs);
    });

    it('updates custom ArgModifier transforming a nested subQuery when entities are added', () => {
        world.step();
        const baselineEntitySubs = world.entities.events.setAlways.subscriberCount;

        const fooQuery = new Query([FOO_COMPONENT] as const, 'CustomModifierSubQuery');
        const fooCountModifier = new ArgModifier<readonly [typeof fooQuery], Component<number>>({
            query: new Query([fooQuery] as const),
            transform: (rows) => right(rows.length),
        });
        const counts: number[] = [];

        const sys = new System({
            name: 'CustomModifierCountSys',
            args: [SingletonComponent, fooCountModifier] as const,
            step: (_s, count) => {
                counts.push(count);
            },
        });

        world.addSystem(sys);
        world.step();
        expect(counts).toEqual([0]);

        world.entities.set('e1', new Entity().addComponent(FOO_COMPONENT, { x: 1 }));
        world.step();
        world.step();
        expect(counts).toEqual([0, 1, 1]);

        world.entities.set('e2', new Entity().addComponent(FOO_COMPONENT, { x: 2 }));
        world.step();
        expect(counts).toEqual([0, 1, 1, 2]);

        world.removeSystem(sys);
        expect(world.entities.events.setAlways.subscriberCount).toBe(baselineEntitySubs);
    });

    it('does not execute a downstream system removed mid-targeted-event or re-subscribe its subQuery', () => {
        world.step();
        const baselineQueries = world.cachedQueryCount;

        const TargetedEvent = new EcsEvent<'noop' | 'remove'>('TargetedRemovalEvent');
        const subQuery = new Query([BAR_COMPONENT] as const, 'DownstreamSubQuery');
        let sysARuns = 0;
        let sysBRuns = 0;

        const sysB = new System({
            name: 'DownstreamRemovedSysB',
            events: [TargetedEvent],
            args: [FOO_COMPONENT, subQuery] as const,
            step: () => {
                sysBRuns++;
            },
        });

        const sysA = new System({
            name: 'RemoverSysA',
            events: [TargetedEvent],
            before: [sysB],
            args: [TargetedEvent, FOO_COMPONENT, GetWorld] as const,
            step: (action, _foo, w) => {
                sysARuns++;
                if (action === 'remove') {
                    w.removeSystem(sysB);
                }
            },
        });

        world.entities.set('target', new Entity().addComponent(FOO_COMPONENT, { x: 1 }));
        world.entities.set('bar1', new Entity().addComponent(BAR_COMPONENT, { y: 'hello' }));
        world.addSystem(sysA);
        world.addSystem(sysB);

        // Warm up: both systems run and subQuery is subscribed.
        world.emitNow(TargetedEvent, 'noop', ['target']);
        expect(sysARuns).toBe(1);
        expect(sysBRuns).toBe(1);
        expect(world.cachedQueryCount).toBe(baselineQueries + 3);

        // sysA removes sysB mid-event: sysB must not run and subQuery must stay unsubscribed.
        world.emitNow(TargetedEvent, 'remove', ['target']);
        expect(sysARuns).toBe(2);
        expect(sysBRuns).toBe(1);
        expect(world.cachedQueryCount).toBe(baselineQueries + 1);

        world.removeSystem(sysA);
        expect(world.cachedQueryCount).toBe(baselineQueries);
    });

    it('treats duplicate removeSystem calls as idempotent', () => {
        world.step();
        const baselineQueries = world.cachedQueryCount;

        const subQuery = new Query([BAR_COMPONENT] as const, 'IdempotentSubQuery');
        const sys = new System({
            name: 'IdempotentRemoveSys',
            args: [SingletonComponent, subQuery] as const,
            step: () => { },
        });

        world.addSystem(sys);
        world.step();
        expect(world.cachedQueryCount).toBe(baselineQueries + 2);

        expect(() => world.removeSystem(sys)).not.toThrow();
        expect(world.cachedQueryCount).toBe(baselineQueries);

        expect(() => world.removeSystem(sys)).not.toThrow();
        expect(world.cachedQueryCount).toBe(baselineQueries);
    });

    it('cleans up nested Optional(Optional(subQuery)) listeners when removing a system', () => {
        world.step();
        const baselineQueries = world.cachedQueryCount;

        const subQuery = new Query([FOO_COMPONENT] as const, 'DoubleOptionalSubQuery');
        const seen: number[][] = [];
        const sys = new System({
            name: 'DoubleOptionalSubQuerySys',
            args: [SingletonComponent, Optional(Optional(subQuery))] as const,
            step: (_s, rows) => {
                seen.push((rows ?? []).map(([foo]) => foo.x));
            },
        });

        world.entities.set('e1', new Entity().addComponent(FOO_COMPONENT, { x: 11 }));
        world.addSystem(sys);
        world.step();
        expect(seen).toEqual([[11]]);
        expect(world.cachedQueryCount).toBe(baselineQueries + 2);

        world.entities.set('e2', new Entity().addComponent(FOO_COMPONENT, { x: 22 }));
        world.step();
        expect(seen).toEqual([[11], [11, 22]]);

        world.removeSystem(sys);
        expect(world.cachedQueryCount).toBe(baselineQueries);
    });

    it('runs a downstream system removed and re-added mid-step against live entities and subscriptions', () => {
        world.step();
        const baselineEntitySubs = world.entities.events.setAlways.subscriberCount;
        const baselineResourceSubs = world.resources.events.setAlways.subscriberCount;

        const seenByB: number[][] = [];
        let shouldReAdd = false;

        const sysB = new System({
            name: 'DownstreamReAddedStepSysB',
            args: [FOO_COMPONENT] as const,
            step: (foo) => {
                seenByB[seenByB.length - 1].push(foo.x);
            },
        });

        const sysA = new System({
            name: 'ReAdderStepSysA',
            before: [sysB],
            args: [SingletonComponent, GetWorld] as const,
            step: (_s, w) => {
                seenByB.push([]);
                if (shouldReAdd) {
                    shouldReAdd = false;
                    w.removeSystem(sysB);
                    w.addSystem(sysB);
                }
            },
        });

        world.entities.set('e1', new Entity().addComponent(FOO_COMPONENT, { x: 1 }));
        world.addSystem(sysA);
        world.addSystem(sysB);

        // Warm up boundSystems and query cache.
        world.step();
        expect(seenByB).toEqual([[1]]);

        // Remove and re-add sysB mid-step: sysB must still run on live entities this step.
        shouldReAdd = true;
        world.step();
        expect(seenByB).toEqual([[1], [1]]);

        // Subsequent entity mutations must be observed by sysB's live QueryCacheEntry.
        world.entities.set('e2', new Entity().addComponent(FOO_COMPONENT, { x: 2 }));
        world.step();
        expect(seenByB).toEqual([[1], [1], [1, 2]]);

        world.removeSystem(sysA);
        world.removeSystem(sysB);
        expect(world.entities.events.setAlways.subscriberCount).toBe(baselineEntitySubs);
        expect(world.resources.events.setAlways.subscriberCount).toBe(baselineResourceSubs);
    });

    it('runs a downstream system removed and re-added mid-targeted-event against live entities and subscriptions', () => {
        world.step();
        const baselineEntitySubs = world.entities.events.setAlways.subscriberCount;
        const baselineResourceSubs = world.resources.events.setAlways.subscriberCount;

        const TargetedEvent = new EcsEvent<'noop' | 'readd'>('TargetedReAddEvent');
        const subQuery = new Query([BAR_COMPONENT] as const, 'TargetedReAddSubQuery');
        const seenByB: Array<[number, string[]]> = [];

        const sysB = new System({
            name: 'DownstreamReAddedEventSysB',
            events: [TargetedEvent],
            args: [FOO_COMPONENT, subQuery] as const,
            step: (foo, bars) => {
                seenByB.push([foo.x, bars.map(([bar]) => bar.y)]);
            },
        });

        const sysA = new System({
            name: 'ReAdderEventSysA',
            events: [TargetedEvent],
            before: [sysB],
            args: [TargetedEvent, FOO_COMPONENT, GetWorld] as const,
            step: (action, _foo, w) => {
                if (action === 'readd') {
                    w.removeSystem(sysB);
                    w.addSystem(sysB);
                }
            },
        });

        world.entities.set('target', new Entity().addComponent(FOO_COMPONENT, { x: 10 }));
        world.entities.set('bar1', new Entity().addComponent(BAR_COMPONENT, { y: 'b1' }));
        world.addSystem(sysA);
        world.addSystem(sysB);

        // Warm up boundSystems and query cache.
        world.emitNow(TargetedEvent, 'noop', ['target']);
        expect(seenByB).toEqual([[10, ['b1']]]);

        // Remove and re-add sysB mid-targeted-event: sysB must still run with live entries.
        world.emitNow(TargetedEvent, 'readd', ['target']);
        expect(seenByB).toEqual([
            [10, ['b1']],
            [10, ['b1']],
        ]);

        // Subsequent mutations to both targeted entities and subQuery entities must stay live.
        world.entities.set('bar2', new Entity().addComponent(BAR_COMPONENT, { y: 'b2' }));
        world.entities.set('target2', new Entity().addComponent(FOO_COMPONENT, { x: 20 }));
        world.emitNow(TargetedEvent, 'noop', ['target2']);
        expect(seenByB).toEqual([
            [10, ['b1']],
            [10, ['b1']],
            [20, ['b1', 'b2']],
        ]);

        world.removeSystem(sysA);
        world.removeSystem(sysB);
        expect(world.entities.events.setAlways.subscriberCount).toBe(baselineEntitySubs);
        expect(world.resources.events.setAlways.subscriberCount).toBe(baselineResourceSubs);
    });

    it('keeps runQuery(parentQuery) live after removing a system that shares its subQuery', () => {
        const subQuery = new Query([FOO_COMPONENT] as const, 'SharedRunQuerySub');
        const parentQuery = new Query([SingletonComponent, subQuery] as const, 'ParentRunQuery');

        const sysA = new System({
            name: 'SharedSubQueryOwnerSysA',
            args: [SingletonComponent, subQuery] as const,
            step: () => { },
        });

        const runQuery = world.resources.get(RunQuery)!;
        const readParentXs = () => {
            const rows = runQuery(parentQuery);
            expect(rows.length).toBe(1);
            return rows[0][1].map(([foo]) => foo.x);
        };

        world.entities.set('e1', new Entity().addComponent(FOO_COMPONENT, { x: 1 }));
        world.addSystem(sysA);
        world.step();

        // Populate parentQuery cache and childEntries while sysA shares subQuery.
        expect(readParentXs()).toEqual([1]);
        expect(readParentXs()).toEqual([1]);

        // Removing sysA deletes subQuery from QueryCache; parentQuery must invalidate childEntries.
        world.removeSystem(sysA);

        // Add a new entity matching subQuery: runQuery(parentQuery) must reflect it.
        world.entities.set('e2', new Entity().addComponent(FOO_COMPONENT, { x: 2 }));
        expect(readParentXs()).toEqual([1, 2]);
        expect(readParentXs()).toEqual([1, 2]);

        // Subsequent mutations must continue to update runQuery(parentQuery) live.
        world.entities.set('e3', new Entity().addComponent(FOO_COMPONENT, { x: 3 }));
        expect(readParentXs()).toEqual([1, 2, 3]);

        world.entities.delete('e1');
        expect(readParentXs()).toEqual([2, 3]);
    });

    it('rolls back plugin registration if build throws synchronously or rejects asynchronously', async () => {
        let shouldFail = true;
        const syncPlugin: Plugin = {
            name: 'FlakySyncPlugin',
            build() {
                if (shouldFail) {
                    throw new Error('sync build failure');
                }
            },
        };
        await expectAsync(world.addPlugin(syncPlugin)).toBeRejectedWithError('sync build failure');
        expect(world.plugins.has(syncPlugin)).toBeFalse();

        // Retrying after failure succeeds because registration was rolled back.
        shouldFail = false;
        await expectAsync(world.addPlugin(syncPlugin)).toBeResolved();
        expect(world.plugins.has(syncPlugin)).toBeTrue();

        let asyncFail = true;
        const asyncPlugin: Plugin = {
            name: 'FlakyAsyncPlugin',
            async build() {
                await Promise.resolve();
                if (asyncFail) {
                    throw new Error('async build failure');
                }
            },
        };
        await expectAsync(world.addPlugin(asyncPlugin)).toBeRejectedWithError('async build failure');
        expect(world.plugins.has(asyncPlugin)).toBeFalse();

        asyncFail = false;
        await expectAsync(world.addPlugin(asyncPlugin)).toBeResolved();
        expect(world.plugins.has(asyncPlugin)).toBeTrue();
    });

    it('unregisters a plugin in removePlugin even when plugin.remove is omitted', async () => {
        const noRemovePlugin: Plugin = {
            name: 'NoRemovePlugin',
            build() { },
        };
        await world.addPlugin(noRemovePlugin);
        expect(world.plugins.has(noRemovePlugin)).toBeTrue();

        const removed = await world.removePlugin(noRemovePlugin);
        expect(removed).toBeFalse();
        expect(world.plugins.has(noRemovePlugin)).toBeFalse();
    });

    it('continues tearing down remaining plugins in removeAllPlugins and aggregates errors', async () => {
        const tornDown: string[] = [];
        const p1: Plugin = {
            name: 'Plugin1',
            build() { },
            remove() {
                tornDown.push('p1');
            },
        };
        const p2: Plugin = {
            name: 'Plugin2Fails',
            build() { },
            remove() {
                tornDown.push('p2');
                throw new Error('p2 teardown failed');
            },
        };
        const p3: Plugin = {
            name: 'Plugin3Fails',
            build() { },
            remove() {
                tornDown.push('p3');
                throw new Error('p3 teardown failed');
            },
        };

        await world.addPlugin(p1);
        await world.addPlugin(p2);
        await world.addPlugin(p3);

        let caught: unknown;
        try {
            await world.removeAllPlugins();
        } catch (err) {
            caught = err;
        }
        // Reverse order: p3 -> p2 -> p1, all attempted despite failures.
        expect(tornDown).toEqual(['p3', 'p2', 'p1']);
        expect(world.plugins).toEqual(world.basePlugins);
        expect(caught).toBeInstanceOf(AggregateError);
        expect((caught as AggregateError).errors.map((e: Error) => e.message)).toEqual([
            'p3 teardown failed',
            'p2 teardown failed',
        ]);
    });
});
