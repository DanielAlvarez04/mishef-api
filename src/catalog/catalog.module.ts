import { Module } from '@nestjs/common';
import { CategoriesController } from './categories.controller';
import { CategoriesService } from './categories.service';
import { CatalogEntriesService } from './catalog-entries.service';
import { ItemsController } from './items.controller';
import { ItemsService } from './items.service';
import { MenusController } from './menus.controller';
import { MenusService } from './menus.service';
import { OptionsController } from './options.controller';
import { OptionsService } from './options.service';
import { RecipesController } from './recipes.controller';
import { RecipesService } from './recipes.service';
import { CatalogImportService } from './catalog-import.service';
import { IngredientQuantitiesService } from './ingredient-quantities.service';
import { IngredientOptionGroupsService } from './ingredient-option-groups.service';
import { UnitsController } from './units.controller';

@Module({
  controllers: [
    CategoriesController,
    ItemsController,
    MenusController,
    OptionsController,
    RecipesController,
    UnitsController,
  ],
  providers: [
    CategoriesService,
    CatalogEntriesService,
    ItemsService,
    MenusService,
    OptionsService,
    RecipesService,
    CatalogImportService,
    IngredientQuantitiesService,
    IngredientOptionGroupsService,
  ],
  exports: [
    CatalogEntriesService,
    IngredientOptionGroupsService,
    ItemsService,
  ],
})
export class CatalogModule {}
